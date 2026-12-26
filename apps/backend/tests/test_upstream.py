from __future__ import annotations

import httpx
import pytest
from app import dependencies as deps
from app.services import upstream
from app.services.errors import UpstreamServiceError
from tenacity import retry, retry_if_exception, stop_after_attempt, wait_none


def _http_error(status: int, message: str = "error") -> httpx.HTTPStatusError:
    req = httpx.Request("POST", "https://api.mistral.ai/v1/embeddings")
    resp = httpx.Response(status, text=message)
    return httpx.HTTPStatusError(message, request=req, response=resp)


def _wrapped_retry_error(inner: Exception) -> Exception:
    @retry(
        retry=retry_if_exception(lambda _: True),
        wait=wait_none(),
        stop=stop_after_attempt(1),
    )
    def boom():
        raise inner

    try:
        boom()
    except Exception as exc:
        return exc
    raise AssertionError("expected RetryError")


def test_unwrap_and_translate_retry_error_502():
    wrapped = _wrapped_retry_error(_http_error(502, "502 Bad Gateway"))

    assert isinstance(upstream.unwrap_exception(wrapped), httpx.HTTPStatusError)
    assert upstream.upstream_status_code(wrapped) == 502
    assert upstream.is_transient_upstream_error(wrapped) is True

    translated = upstream.translate_upstream_error(
        wrapped, service="Mistral's embedding service"
    )
    assert isinstance(translated, UpstreamServiceError)
    assert "502" in str(translated)
    assert "temporarily unavailable" in str(translated).lower()
    assert "RetryError" not in str(translated)


@pytest.mark.parametrize("status", [400, 401, 402, 403, 404, 422])
def test_permanent_status_codes_are_not_transient(status):
    assert upstream.is_transient_upstream_error(_http_error(status)) is False


@pytest.mark.parametrize("status", [408, 429, 500, 502, 503, 504])
def test_transient_status_codes_are_retryable(status):
    assert upstream.is_transient_upstream_error(_http_error(status)) is True


def test_translate_402_429_timeout_transport():
    err_402 = upstream.translate_upstream_error(_wrapped_retry_error(_http_error(402)))
    assert "no credits or budget" in str(err_402).lower()

    err_429 = upstream.translate_upstream_error(_http_error(429))
    assert "rate limiting" in str(err_429).lower()

    timeout = httpx.ReadTimeout("timed out")
    assert upstream.is_transient_upstream_error(timeout) is True
    err_timeout = upstream.translate_upstream_error(timeout)
    assert "timed out" in str(err_timeout).lower()

    conn = httpx.ConnectError("connection reset")
    assert upstream.is_transient_upstream_error(conn) is True
    err_conn = upstream.translate_upstream_error(conn)
    assert "could not reach" in str(err_conn).lower()


def test_translate_unknown_wrapped_retry_error_never_leaks_future_repr():
    wrapped = _wrapped_retry_error(RuntimeError("upstream exploded"))
    translated = upstream.translate_upstream_error(wrapped)
    assert isinstance(translated, UpstreamServiceError)
    assert "upstream exploded" in str(translated)
    assert "RetryError" not in str(translated)


def test_call_with_transient_retry_recovers_after_502():
    attempts = 0
    sleeps: list[float] = []

    def flaky():
        nonlocal attempts
        attempts += 1
        if attempts < 2:
            raise _http_error(502, "Bad Gateway")
        return "ok"

    result = upstream.call_with_transient_retry(
        flaky,
        max_retries=2,
        base_delay=1.0,
        sleep=sleeps.append,
        rng=lambda: 0.0,
    )
    assert result == "ok"
    assert attempts == 2
    assert sleeps == [1.0]


def test_call_with_transient_retry_never_retries_402():
    attempts = 0
    sleeps: list[float] = []

    def billing():
        nonlocal attempts
        attempts += 1
        raise _http_error(402, "Payment Required")

    with pytest.raises(httpx.HTTPStatusError) as exc_info:
        upstream.call_with_transient_retry(
            billing, max_retries=3, base_delay=1.0, sleep=sleeps.append
        )
    assert exc_info.value.response.status_code == 402
    assert attempts == 1
    assert sleeps == []


def test_call_with_transient_retry_unwraps_when_exhausted():
    attempts = 0
    sleeps: list[float] = []

    def always_502():
        nonlocal attempts
        attempts += 1
        raise _wrapped_retry_error(_http_error(502, "Bad Gateway"))

    with pytest.raises(httpx.HTTPStatusError) as exc_info:
        upstream.call_with_transient_retry(
            always_502,
            max_retries=2,
            base_delay=0.5,
            sleep=sleeps.append,
            rng=lambda: 0.0,
        )
    assert exc_info.value.response.status_code == 502
    assert attempts == 3
    assert sleeps == [0.5, 1.0]


def test_embedding_model_disables_broken_tenacity_and_batches_chunks(monkeypatch):
    monkeypatch.setenv("MISTRAL_API_KEY", "test-key")
    deps.get_embedding_model.cache_clear()
    try:
        model = deps.get_embedding_model()
        assert model.max_retries is None
        assert model.wait_time is None

        # 20 ~900-token chunks (~3600 chars) should pack into far fewer than 5 batches
        # (DummyTokenizer used len(text) = 3600 and sliced into 5 batches of 4).
        chunks = ["word " * 720 for _ in range(20)]
        batches = list(model._get_batches(chunks))
        assert len(batches) <= 2
        assert sum(len(b) for b in batches) == 20
    finally:
        deps.get_embedding_model.cache_clear()
