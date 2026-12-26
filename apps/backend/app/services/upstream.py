"""Shared upstream error unwrapping, translation, and transient retry helpers."""

from __future__ import annotations

import logging
import random
import time
from collections.abc import Callable
from typing import TypeVar

import httpx

from app.observability import add_breadcrumb
from app.services.errors import UpstreamServiceError

logger = logging.getLogger(__name__)

T = TypeVar("T")

_MAX_UNWRAP_DEPTH = 5
_RETRYABLE_STATUS_CODES = frozenset({408, 429, 500, 502, 503, 504})
_NON_RETRYABLE_STATUS_CODES = frozenset({400, 401, 402, 403, 404, 422})


def unwrap_exception(exc: BaseException) -> BaseException:
    """Unwrap ``tenacity.RetryError`` (and duck-typed equivalents) to the root error."""
    current: BaseException = exc
    for _ in range(_MAX_UNWRAP_DEPTH):
        last_attempt = getattr(current, "last_attempt", None)
        if last_attempt is None:
            break
        get_exc = getattr(last_attempt, "exception", None)
        if not callable(get_exc):
            break
        try:
            inner = get_exc()
        except Exception:
            break
        if inner is None or inner is current or not isinstance(inner, BaseException):
            break
        current = inner
    return current


def upstream_status_code(exc: BaseException) -> int | None:
    """Extract an HTTP status code from an upstream exception, if present."""
    root = unwrap_exception(exc)
    response = getattr(root, "response", None)
    status = getattr(response, "status_code", None)
    if isinstance(status, int) and not isinstance(status, bool):
        return status
    raw_status = getattr(root, "status_code", None)
    if isinstance(raw_status, int) and not isinstance(raw_status, bool):
        return raw_status
    return None


def is_transient_upstream_error(exc: BaseException) -> bool:
    """Return True only for temporary upstream failures worth retrying.

    Permanent client/billing errors (400, 401, 402, 403, 404, 422) and
    arbitrary application exceptions return False.
    """
    root = unwrap_exception(exc)
    status = upstream_status_code(root)
    if status is not None:
        if status in _NON_RETRYABLE_STATUS_CODES:
            return False
        if status in _RETRYABLE_STATUS_CODES or 500 <= status < 600:
            return True
        return False

    return isinstance(
        root,
        (
            httpx.TimeoutException,
            httpx.TransportError,
            TimeoutError,
            ConnectionError,
        ),
    )


def translate_upstream_error(
    exc: Exception,
    *,
    service: str = "Mistral's service",
) -> UpstreamServiceError | None:
    """Translate provider errors (including wrapped RetryErrors) into user copy."""
    root = unwrap_exception(exc)
    was_wrapped = root is not exc
    status = upstream_status_code(root)
    text = str(root).lower()

    if status == 402 or "payment required" in text or "billing_no_api_budget" in text:
        add_breadcrumb(
            "upstream",
            "Mistral quota/billing error (402)",
            level="error",
            data={"status_code": 402},
        )
        return UpstreamServiceError(
            "The Mistral API account has no credits or budget configured. "
            "Add credits in the Mistral console or use a funded API key."
        )
    if status == 429 or "rate limit" in text:
        add_breadcrumb(
            "upstream",
            "Mistral rate limit error (429)",
            level="warning",
            data={"status_code": 429},
        )
        return UpstreamServiceError(
            "Mistral is rate limiting this key. Try again shortly."
        )
    if status is not None and 500 <= status < 600:
        add_breadcrumb(
            "upstream",
            f"Mistral upstream server error ({status})",
            level="warning",
            data={"status_code": status},
        )
        return UpstreamServiceError(
            f"{service} is temporarily unavailable (HTTP {status}). "
            "Please retry in a few moments."
        )
    if (
        isinstance(root, (httpx.TimeoutException, TimeoutError))
        or status == 408
        or "timed out" in text
    ):
        add_breadcrumb(
            "upstream",
            "Mistral upstream timeout",
            level="warning",
            data={"status_code": status},
        )
        return UpstreamServiceError(
            f"{service} timed out while handling this request. "
            "Please retry in a few moments."
        )
    if isinstance(root, (httpx.TransportError, ConnectionError)):
        add_breadcrumb(
            "upstream",
            "Mistral upstream transport error",
            level="warning",
        )
        return UpstreamServiceError(
            f"Could not reach {service} right now. Please retry in a few moments."
        )
    if was_wrapped:
        detail = str(root).strip() or type(root).__name__
        return UpstreamServiceError(f"{service} request failed: {detail}")
    return None


def call_with_transient_retry(
    fn: Callable[[], T],
    *,
    max_retries: int = 2,
    base_delay: float = 1.0,
    max_delay: float = 8.0,
    sleep: Callable[[float], None] = time.sleep,
    rng: Callable[[], float] = random.random,
    label: str = "upstream request",
) -> T:
    """Invoke ``fn`` with jittered exponential backoff on transient failures.

    When retries are exhausted or a non-transient error occurs, raises the
    unwrapped exception directly so callers never see opaque ``RetryError`` wrappers.
    """
    attempts = max(0, int(max_retries))
    for attempt in range(attempts + 1):
        try:
            return fn()
        except Exception as exc:
            root = unwrap_exception(exc)
            if attempt >= attempts or not is_transient_upstream_error(root):
                if root is not exc and isinstance(root, Exception):
                    raise root from exc
                raise
            delay = min(max_delay, max(0.0, base_delay) * (2**attempt))
            if delay > 0:
                delay += rng() * min(0.25, delay * 0.25)
            status = upstream_status_code(root)
            logger.warning(
                "transient %s failure (attempt %d/%d, status=%s); retrying in %.2fs: %s",
                label,
                attempt + 1,
                attempts + 1,
                status,
                delay,
                root,
            )
            if delay > 0:
                sleep(delay)
    raise AssertionError("unreachable")  # pragma: no cover
