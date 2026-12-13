from __future__ import annotations

import builtins
import json
import logging
import sys
import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

import main as backend_main
from app import observability
from app.services import documents
from app.services.store import MemoryStore
from fastapi.testclient import TestClient


def test_sanitize_request_id_accepts_valid_and_replaces_invalid():
    assert observability.sanitize_request_id("req-123_abc.456:7") == "req-123_abc.456:7"
    assert observability.sanitize_request_id("  trimmed-id  ") == "trimmed-id"

    for bad in (None, "", "   ", "bad id with spaces", "a" * 129, "bad\nheader"):
        generated = observability.sanitize_request_id(bad)
        parsed = uuid.UUID(generated)
        assert str(parsed) == generated


def test_request_id_contextvar_propagation():
    assert observability.get_request_id() == "-"
    token = observability.set_request_id("trace-42")
    try:
        assert observability.get_request_id() == "trace-42"
    finally:
        observability.reset_request_id(token)
    assert observability.get_request_id() == "-"


def test_structured_json_formatter_includes_request_id_and_extras():
    formatter = observability.StructuredJsonFormatter()
    token = observability.set_request_id("req-json-1")
    try:
        record = logging.LogRecord(
            name="bookify.test",
            level=logging.INFO,
            pathname=__file__,
            lineno=10,
            msg="indexed %s",
            args=("doc-1",),
            exc_info=None,
        )
        record.event = "document_ready"
        record.document_id = "doc-1"
        record.status_code = 200
        record.duration_ms = 123.45
        observability.RequestIdFilter().filter(record)
        payload = json.loads(formatter.format(record))
    finally:
        observability.reset_request_id(token)

    assert payload["level"] == "INFO"
    assert payload["logger"] == "bookify.test"
    assert payload["message"] == "indexed doc-1"
    assert payload["request_id"] == "req-json-1"
    assert payload["event"] == "document_ready"
    assert payload["document_id"] == "doc-1"
    assert payload["status_code"] == 200
    assert payload["duration_ms"] == 123.45
    assert "timestamp" in payload


def test_configure_logging_does_not_duplicate_handlers():
    root = logging.getLogger()
    observability.configure_logging(log_format="json", log_level="INFO")
    observability.configure_logging(log_format="text", log_level="DEBUG")
    try:
        marked = [
            h
            for h in root.handlers
            if getattr(h, observability._HANDLER_MARKER, False)
        ]
        assert len(marked) == 1
        assert isinstance(marked[0].formatter, logging.Formatter)
        assert not isinstance(
            marked[0].formatter, observability.StructuredJsonFormatter
        )
    finally:
        observability.configure_logging(log_format="json", log_level="INFO")


def test_middleware_generates_echoes_and_sanitizes_request_id():
    client = TestClient(backend_main.app)

    # Absent -> generated UUID
    resp_auto = client.get("/health")
    assert resp_auto.status_code == 200
    auto_id = resp_auto.headers.get(observability.REQUEST_ID_HEADER)
    assert auto_id is not None
    uuid.UUID(auto_id)

    # Provided valid -> echoed
    resp_echo = client.get(
        "/health", headers={observability.REQUEST_ID_HEADER: "frontend-req-99"}
    )
    assert resp_echo.status_code == 200
    assert resp_echo.headers.get(observability.REQUEST_ID_HEADER) == "frontend-req-99"

    # Invalid -> replaced with safe UUID
    resp_bad = client.get(
        "/health", headers={observability.REQUEST_ID_HEADER: "invalid id!\n"}
    )
    assert resp_bad.status_code == 200
    replaced_id = resp_bad.headers.get(observability.REQUEST_ID_HEADER)
    assert replaced_id is not None
    assert replaced_id != "invalid id!\n"
    uuid.UUID(replaced_id)


def test_middleware_echoes_request_id_on_service_error(monkeypatch):
    store = MemoryStore()
    monkeypatch.setattr(documents, "get_store", lambda: store)
    client = TestClient(backend_main.app)

    resp = client.get(
        "/documents/nonexistent-doc",
        headers={observability.REQUEST_ID_HEADER: "err-trace-7"},
    )
    assert resp.status_code == 404
    assert resp.headers.get(observability.REQUEST_ID_HEADER) == "err-trace-7"


def test_sentry_helpers_are_safe_noops_when_sdk_missing():
    real_import = builtins.__import__

    def fake_import(name, *args, **kwargs):
        if name == "sentry_sdk":
            raise ImportError("sentry_sdk not installed")
        return real_import(name, *args, **kwargs)

    with (
        patch.dict(sys.modules, {"sentry_sdk": None}),
        patch.object(builtins, "__import__", side_effect=fake_import),
    ):
        observability.set_request_id_scope("req-1")
        observability.set_document_context("doc-1", source_kind="pdf")
        observability.add_breadcrumb("indexing", "started", data={"document_id": "doc-1"})
        observability.capture_message("stalled", level="warning", event="document_stalled")
        observability.capture_exception(RuntimeError("boom"))


def test_watchdog_emits_structured_log_and_sentry_message_on_max_attempts(
    caplog, monkeypatch
):
    store = MemoryStore()
    store.write_status(
        "doc-max",
        file_name="stuck.pdf",
        status="indexing",
        index_attempts=3,
    )
    store.statuses["doc-max"]["updated_at"] = datetime.now(UTC) - timedelta(hours=1)

    captured: list[tuple[str, str, dict[str, str]]] = []
    monkeypatch.setattr(
        documents,
        "capture_message",
        lambda msg, level="warning", **tags: captured.append((msg, level, tags)),
    )

    with caplog.at_level(logging.WARNING, logger="app.services.documents"):
        recovered = documents.recover_stalled_documents(store=store)

    assert recovered == []
    assert store.read_status("doc-max")["status"] == "failed"
    assert any(
        getattr(rec, "event", None) == "document_max_attempts_exceeded"
        and getattr(rec, "document_id", None) == "doc-max"
        for rec in caplog.records
    )
    assert len(captured) == 1
    assert captured[0][1] == "error"
    assert captured[0][2]["event"] == "document_max_attempts_exceeded"
    assert captured[0][2]["document_id"] == "doc-max"
