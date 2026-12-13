from __future__ import annotations

import contextvars
import json
import logging
import re
import sys
from datetime import UTC, datetime
from typing import Any
from uuid import uuid4

from app.config import settings

REQUEST_ID_HEADER = "X-Request-ID"
_REQUEST_ID_PATTERN = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
_HANDLER_MARKER = "_bookify_observability_handler"

_request_id_var: contextvars.ContextVar[str] = contextvars.ContextVar(
    "bookify_request_id", default="-"
)

_EXTRA_FIELDS = (
    "event",
    "document_id",
    "status_code",
    "duration_ms",
    "method",
    "path",
    "attempt",
    "max_attempts",
    "source_kind",
    "ocr_provider",
    "chunks",
)


def sanitize_request_id(value: str | None) -> str:
    """Return a bounded, safe request ID or generate a new UUIDv4."""
    if value is not None:
        candidate = value.strip()
        if _REQUEST_ID_PATTERN.match(candidate):
            return candidate
    return str(uuid4())


def get_request_id() -> str:
    """Return the current request ID from contextvars, or '-' outside a request."""
    return _request_id_var.get()


def set_request_id(request_id: str) -> contextvars.Token[str]:
    return _request_id_var.set(request_id)


def reset_request_id(token: contextvars.Token[str]) -> None:
    _request_id_var.reset(token)


class RequestIdFilter(logging.Filter):
    """Attach the active request ID to every log record."""

    def filter(self, record: logging.LogRecord) -> bool:
        if not getattr(record, "request_id", None):
            record.request_id = get_request_id()
        return True


class StructuredJsonFormatter(logging.Formatter):
    """Format log records as single-line JSON for log aggregation and alerting."""

    def format(self, record: logging.LogRecord) -> str:
        payload: dict[str, Any] = {
            "timestamp": datetime.fromtimestamp(record.created, tz=UTC).isoformat(),
            "level": record.levelname,
            "logger": record.name,
            "message": record.getMessage(),
            "request_id": getattr(record, "request_id", None) or get_request_id(),
        }
        for field in _EXTRA_FIELDS:
            value = getattr(record, field, None)
            if value is not None:
                payload[field] = value
        if record.exc_info:
            payload["exception"] = self.formatException(record.exc_info)
        return json.dumps(payload, default=str)


def configure_logging(
    *, log_format: str | None = None, log_level: str | None = None
) -> None:
    """Configure root logging in JSON or text mode without duplicating handlers."""
    fmt = (log_format if log_format is not None else settings.log_format).lower()
    raw_level = (log_level if log_level is not None else settings.log_level).upper()
    level = getattr(logging, raw_level, logging.INFO)

    root = logging.getLogger()
    root.setLevel(level)

    handler: logging.Handler | None = None
    for existing in root.handlers:
        if getattr(existing, _HANDLER_MARKER, False):
            handler = existing
            break

    if handler is None:
        handler = logging.StreamHandler(sys.stdout)
        setattr(handler, _HANDLER_MARKER, True)
        handler.addFilter(RequestIdFilter())
        root.addHandler(handler)

    if fmt == "json":
        handler.setFormatter(StructuredJsonFormatter())
    else:
        handler.setFormatter(
            logging.Formatter(
                "%(asctime)s %(levelname)s [%(name)s] [req=%(request_id)s] %(message)s"
            )
        )


def init_sentry() -> None:
    """Initialize Sentry when a DSN is configured. Safe no-op otherwise."""
    if not settings.sentry_dsn:
        return

    try:
        import sentry_sdk
        from sentry_sdk.integrations.fastapi import FastApiIntegration
        from sentry_sdk.integrations.logging import LoggingIntegration
    except ImportError:
        return

    sentry_sdk.init(
        dsn=settings.sentry_dsn,
        environment=settings.sentry_environment,
        traces_sample_rate=settings.sentry_traces_sample_rate,
        integrations=[
            FastApiIntegration(),
            LoggingIntegration(level=None, event_level="ERROR"),
        ],
        send_default_pii=False,
    )


def _get_sentry_sdk() -> Any | None:
    try:
        import sentry_sdk
    except ImportError:
        return None
    return sentry_sdk


def set_request_id_scope(request_id: str) -> None:
    """Attach request_id to the current Sentry scope when available."""
    sdk = _get_sentry_sdk()
    if sdk is None:
        return
    try:
        sdk.set_tag("request_id", request_id)
    except Exception:
        return


def set_document_context(document_id: str, **extra: Any) -> None:
    """Tag the active Sentry scope with document metadata."""
    sdk = _get_sentry_sdk()
    if sdk is None:
        return
    try:
        sdk.set_tag("document_id", document_id)
        if extra:
            sdk.set_context("document", {"document_id": document_id, **extra})
    except Exception:
        return


def add_breadcrumb(
    category: str,
    message: str,
    level: str = "info",
    data: dict[str, Any] | None = None,
) -> None:
    """Record a Sentry breadcrumb without requiring the SDK."""
    sdk = _get_sentry_sdk()
    if sdk is None:
        return
    try:
        sdk.add_breadcrumb(
            category=category,
            message=message,
            level=level,
            data=data or {},
        )
    except Exception:
        return


def capture_message(
    message: str, level: str = "warning", **tags: str
) -> None:
    """Emit a Sentry message for alertable lifecycle events."""
    sdk = _get_sentry_sdk()
    if sdk is None:
        return
    try:
        scope_ctx = sdk.new_scope() if hasattr(sdk, "new_scope") else sdk.push_scope()
        with scope_ctx as scope:
            request_id = get_request_id()
            if request_id and request_id != "-":
                scope.set_tag("request_id", request_id)
            for key, value in tags.items():
                scope.set_tag(key, value)
            sdk.capture_message(message, level=level)
    except Exception:
        return


def capture_exception(error: BaseException) -> None:
    """Report a handled exception to Sentry without requiring the SDK."""
    sdk = _get_sentry_sdk()
    if sdk is None:
        return
    try:
        sdk.capture_exception(error)
    except Exception:
        return
