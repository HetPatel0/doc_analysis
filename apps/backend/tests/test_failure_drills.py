"""Phase 4.4 failure drills: restart mid-index, DB kill, Mistral 429/timeout,
full disk, and watchdog auto-retry without orphaned or duplicate chunks.
"""

from __future__ import annotations

import errno
import time
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from unittest.mock import MagicMock

import pytest
from app.config import settings
from app.services import documents, insights
from app.services.store import PostgresStore, get_store
from langchain_core.documents import Document


class _DeterministicSplitter:
    window = 200

    def __init__(self, **kwargs):
        self.kwargs = kwargs

    @classmethod
    def from_tiktoken_encoder(cls, **kwargs):
        return cls(**kwargs)

    def split_documents(self, docs):
        out = []
        for source in docs:
            text = source.page_content
            for start in range(0, len(text), self.window):
                part = text[start : start + self.window]
                if len(part.strip()) >= 40:
                    out.append(
                        Document(page_content=part, metadata=dict(source.metadata))
                    )
        return out


class _DeterministicEmbeddings:
    def embed_documents(self, texts):
        return [[float(len(t)), float(i)] for i, t in enumerate(texts)]


def _assert_clean_chunks(document_id: str, expected_count: int) -> None:
    store = get_store()
    assert store.count_chunks(document_id) == expected_count
    listed = store.list_chunks(document_id)
    assert len(listed) == expected_count
    indices = [item["chunk_index"] for item in listed]
    assert indices == list(range(expected_count))


def _install_text_pipeline(monkeypatch, pages: list[str], *, embed_model=None) -> None:
    class _Loader:
        def __init__(self, path):
            self.path = path

        def load(self):
            return [
                Document(page_content=text, metadata={"page": i})
                for i, text in enumerate(pages)
            ]

    monkeypatch.setattr(
        documents.deps,
        "get_indexing_dependencies",
        lambda: (_Loader, _DeterministicSplitter),
    )
    monkeypatch.setattr(
        documents.deps,
        "get_embedding_model",
        lambda: embed_model or _DeterministicEmbeddings(),
    )
    monkeypatch.setattr(
        documents.insights,
        "generate_insights",
        lambda chunks: dict(insights.EMPTY_INSIGHTS),
    )
    monkeypatch.setattr(settings, "ocr_provider", "off")


def _wait_for_status(
    document_id: str, target_statuses: set[str], *, timeout: float = 5.0
) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        record = get_store().read_status(document_id)
        if record and record.get("status") in target_statuses:
            return record
        time.sleep(0.02)
    raise AssertionError(
        f"Timed out waiting for {document_id} to reach {target_statuses}; "
        f"last={get_store().read_status(document_id)}"
    )


# ---------------------------------------------------------------------------
# Drill 1: Restart backend mid-index
# ---------------------------------------------------------------------------


def test_restart_mid_index_recovers_without_duplicate_or_orphaned_chunks(
    monkeypatch, tmp_path
):
    """Simulate a process crash mid-index (even after partial/prior chunk writes)
    and verify the restarted watchdog recovers cleanly with zero duplicates.
    """
    pages = ["A" * 220 + " " + "B" * 220]
    _install_text_pipeline(monkeypatch, pages)
    monkeypatch.setattr(settings, "index_stale_seconds", 10)
    monkeypatch.setattr(settings, "index_max_attempts", 3)

    upload = tmp_path / "uploads" / "doc-restart-crash.pdf"
    upload.write_bytes(b"%PDF-1.4\n%crash-drill\n")

    store = get_store()
    # Pretend the previous process wrote stale chunks before crashing mid-index.
    stale_chunks = [
        Document(page_content=f"stale-{i}", metadata={"chunk_index": i})
        for i in range(5)
    ]
    store.replace_chunks(
        "doc-restart", stale_chunks, [[0.1, float(i)] for i in range(5)]
    )
    store.write_status(
        "doc-restart",
        file_name="crash.pdf",
        status="indexing",
        index_attempts=0,
    )
    store.statuses["doc-restart"]["updated_at"] = datetime.now(UTC) - timedelta(
        seconds=60
    )
    # Process restarted -> in-memory active set is empty.
    monkeypatch.setattr(documents, "_active_indexing", set())

    recovered = documents.recover_stalled_documents(store=store)
    assert recovered == ["doc-restart"]

    final = _wait_for_status("doc-restart", {"ready", "failed"})
    assert final["status"] == "ready"
    assert final["index_attempts"] == 1
    expected_chunks = final["chunks_indexed"]
    assert expected_chunks == 2
    _assert_clean_chunks("doc-restart", expected_chunks)

    # A subsequent watchdog tick must be a no-op.
    assert documents.recover_stalled_documents(store=store) == []


# ---------------------------------------------------------------------------
# Drill 2: Kill DB connection mid-operation
# ---------------------------------------------------------------------------


def test_postgres_replace_chunks_rolls_back_when_connection_killed(monkeypatch):
    """If the DB connection drops mid-executemany inside replace_chunks, the
    delete + partial insert must roll back so no chunks are lost or duplicated.
    """
    pg = PostgresStore("postgresql://unused:5432/db", embedding_dim=2)
    pg._schema_ready = True

    committed_rows: list[tuple] = [("doc-pg", 0, "existing chunk")]
    staging_rows: list[tuple] = list(committed_rows)
    events: list[str] = []

    class FakeCursor:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def execute(self, sql, params=None):
            if "delete from document_chunk" in sql:
                staging_rows[:] = [r for r in staging_rows if r[0] != params[0]]

        def executemany(self, sql, rows):
            staging_rows.append(rows[0])
            raise RuntimeError("server closed the connection unexpectedly")

    class FakeConn:
        def cursor(self):
            return FakeCursor()

    @contextmanager
    def fake_connect(*, register=True):
        staging_rows[:] = list(committed_rows)
        try:
            yield FakeConn()
        except Exception:
            staging_rows[:] = list(committed_rows)
            events.append("rollback")
            raise
        else:
            committed_rows[:] = list(staging_rows)
            events.append("commit")

    monkeypatch.setattr(pg, "_connect", fake_connect)

    new_chunks = [
        Document(page_content="new-0", metadata={"chunk_index": 0}),
        Document(page_content="new-1", metadata={"chunk_index": 1}),
    ]
    with pytest.raises(RuntimeError, match="server closed the connection"):
        pg.replace_chunks("doc-pg", new_chunks, [[1.0, 0.0], [0.0, 1.0]])

    assert events == ["rollback"]
    assert committed_rows == [("doc-pg", 0, "existing chunk")]


def test_db_disconnect_during_index_marks_failed_and_recovers_on_retry(
    monkeypatch, tmp_path
):
    """Transient DB failure during replace_chunks marks the document failed with
    zero orphaned chunks, and a subsequent retry indexes cleanly.
    """
    pages = ["Paragraph one " * 20]
    _install_text_pipeline(monkeypatch, pages)

    queued = documents.enqueue_upload(
        "db-blip.pdf", "application/pdf", b"%PDF-1.4\n%db-blip\n"
    )
    store = get_store()
    original_replace = store.replace_chunks
    calls = {"n": 0}

    def flaky_replace(document_id, chunks, embeddings):
        calls["n"] += 1
        if calls["n"] == 1:
            raise ConnectionError("psycopg.OperationalError: connection lost")
        return original_replace(document_id, chunks, embeddings)

    monkeypatch.setattr(store, "replace_chunks", flaky_replace)

    documents.index_document(
        queued.document_id,
        queued.file_name,
        queued.upload_path,
        queued.source_kind,
        queued.mime_type,
    )
    failed = store.read_status(queued.document_id)
    assert failed["status"] == "failed"
    assert "connection lost" in failed["error"]
    _assert_clean_chunks(queued.document_id, 0)

    retried = documents.queue_retry(queued.document_id)
    documents.index_document(
        retried.document_id,
        retried.file_name,
        retried.upload_path,
        retried.source_kind,
        retried.mime_type,
    )
    ready = store.read_status(queued.document_id)
    assert ready["status"] == "ready"
    _assert_clean_chunks(queued.document_id, ready["chunks_indexed"])


# ---------------------------------------------------------------------------
# Drill 3: Simulate Mistral 429 / timeout
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "exc_factory",
    [
        lambda: RuntimeError("Mistral API error: status 429 Too Many Requests"),
        lambda: TimeoutError("Mistral request timed out after 30s"),
    ],
)
def test_mistral_429_and_timeout_during_embeddings_fail_cleanly_and_retry(
    monkeypatch, exc_factory
):
    from app.config import settings

    # Disable in-request transient retries so this drill exercises the
    # exhausted-failure + manual-retry recovery path deterministically.
    monkeypatch.setattr(settings, "embedding_max_retries", 0)
    pages = ["Mistral drill content " * 25]
    flaky_embed = MagicMock()
    flaky_embed.embed_documents.side_effect = [
        exc_factory(),
        [[1.0, 0.0], [2.0, 1.0], [3.0, 2.0]],
    ]
    _install_text_pipeline(monkeypatch, pages, embed_model=flaky_embed)

    queued = documents.enqueue_upload(
        "mistral-rate.pdf", "application/pdf", b"%PDF-1.4\n%rate\n"
    )
    documents.index_document(
        queued.document_id,
        queued.file_name,
        queued.upload_path,
        queued.source_kind,
        queued.mime_type,
    )

    store = get_store()
    failed = store.read_status(queued.document_id)
    assert failed["status"] == "failed"
    _assert_clean_chunks(queued.document_id, 0)

    # Restore healthy embedder for retry.
    _install_text_pipeline(monkeypatch, pages)
    retried = documents.queue_retry(queued.document_id)
    documents.index_document(
        retried.document_id,
        retried.file_name,
        retried.upload_path,
        retried.source_kind,
        retried.mime_type,
    )
    ready = store.read_status(queued.document_id)
    assert ready["status"] == "ready"
    _assert_clean_chunks(queued.document_id, ready["chunks_indexed"])


def test_mistral_timeout_during_insights_keeps_document_ready(monkeypatch):
    pages = ["Insights timeout drill " * 20]
    _install_text_pipeline(monkeypatch, pages)
    monkeypatch.setattr(
        documents.insights,
        "generate_insights",
        MagicMock(side_effect=TimeoutError("Mistral insights 504 timeout")),
    )

    queued = documents.enqueue_upload(
        "insights-timeout.pdf", "application/pdf", b"%PDF-1.4\n%insights\n"
    )
    documents.index_document(
        queued.document_id,
        queued.file_name,
        queued.upload_path,
        queued.source_kind,
        queued.mime_type,
    )

    ready = get_store().read_status(queued.document_id)
    assert ready["status"] == "ready"
    assert ready["insights_status"] == "unavailable"
    _assert_clean_chunks(queued.document_id, ready["chunks_indexed"])


# ---------------------------------------------------------------------------
# Drill 4: Full disk (ENOSPC)
# ---------------------------------------------------------------------------


def test_full_disk_during_upload_leaves_no_orphaned_file(monkeypatch):
    def enospc_write(self, data):
        raise OSError(errno.ENOSPC, "No space left on device")

    monkeypatch.setattr("pathlib.Path.write_bytes", enospc_write)

    with pytest.raises(OSError, match="No space left on device"):
        documents.enqueue_upload("full.pdf", "application/pdf", b"%PDF-1.4\n%enospc\n")

    assert list(settings.uploads_dir.iterdir()) == []
    assert get_store().statuses == {}


def test_db_error_during_upload_cleans_up_uploaded_file(monkeypatch):
    store = get_store()
    monkeypatch.setattr(
        store,
        "write_status",
        MagicMock(side_effect=RuntimeError("DB unavailable during enqueue")),
    )

    with pytest.raises(RuntimeError, match="DB unavailable"):
        documents.enqueue_upload(
            "orphan-check.pdf", "application/pdf", b"%PDF-1.4\n%db\n"
        )

    assert list(settings.uploads_dir.iterdir()) == []


def test_full_disk_during_indexing_fails_cleanly_and_recovers(monkeypatch):
    pages = ["Disk full recovery drill " * 20]
    _install_text_pipeline(monkeypatch, pages)

    queued = documents.enqueue_upload(
        "disk-index.txt", "text/plain", b"Disk full recovery drill " * 10
    )

    class _DiskFullLoader:
        def __init__(self, path):
            self.path = path

        def load(self):
            raise OSError(errno.ENOSPC, "No space left on device")

    monkeypatch.setattr(
        documents.deps,
        "get_indexing_dependencies",
        lambda: (_DiskFullLoader, _DeterministicSplitter),
    )
    orig_load_document = documents.loaders.load_document
    monkeypatch.setattr(
        documents.loaders,
        "load_document",
        lambda path, kind: _DiskFullLoader(path).load(),
    )

    documents.index_document(
        queued.document_id,
        queued.file_name,
        queued.upload_path,
        queued.source_kind,
        queued.mime_type,
    )
    failed = get_store().read_status(queued.document_id)
    assert failed["status"] == "failed"
    assert "No space left on device" in failed["error"]
    _assert_clean_chunks(queued.document_id, 0)

    # Free disk space and retry.
    monkeypatch.setattr(documents.loaders, "load_document", orig_load_document)
    _install_text_pipeline(monkeypatch, pages)
    retried = documents.queue_retry(queued.document_id)
    documents.index_document(
        retried.document_id,
        retried.file_name,
        retried.upload_path,
        retried.source_kind,
        retried.mime_type,
    )
    ready = get_store().read_status(queued.document_id)
    assert ready["status"] == "ready"
    _assert_clean_chunks(queued.document_id, ready["chunks_indexed"])


# ---------------------------------------------------------------------------
# Drill 5: Watchdog auto-retry & delete-during-recovery race
# ---------------------------------------------------------------------------


def test_watchdog_auto_retry_exhausts_max_attempts_with_zero_chunks(
    monkeypatch, tmp_path
):
    monkeypatch.setattr(settings, "index_stale_seconds", 5)
    monkeypatch.setattr(settings, "index_max_attempts", 2)

    upload = tmp_path / "uploads" / "doc-stuck-stuck.pdf"
    upload.write_bytes(b"%PDF-1.4\n%stuck\n")

    store = get_store()
    store.write_status(
        "doc-stuck",
        file_name="stuck.pdf",
        status="indexing",
        index_attempts=0,
    )

    # Simulate a loader that keeps hanging/stalling without completing.
    def stalled_index(*args, **kwargs):
        return None

    monkeypatch.setattr(documents, "index_document", stalled_index)

    for expected_attempt in (1, 2):
        store.statuses["doc-stuck"]["updated_at"] = datetime.now(UTC) - timedelta(
            seconds=60
        )
        recovered = documents.recover_stalled_documents(store=store)
        assert recovered == ["doc-stuck"]
        assert store.read_status("doc-stuck")["index_attempts"] == expected_attempt

    # Next stall past max_attempts marks the document failed and stops retrying.
    store.statuses["doc-stuck"]["updated_at"] = datetime.now(UTC) - timedelta(
        seconds=60
    )
    assert documents.recover_stalled_documents(store=store) == []
    final = store.read_status("doc-stuck")
    assert final["status"] == "failed"
    assert "maximum retry attempts" in final["error"].lower()
    _assert_clean_chunks("doc-stuck", 0)


def test_delete_during_watchdog_recovery_leaves_zero_orphaned_chunks(
    monkeypatch, tmp_path
):
    pages = ["Delete race content " * 20]
    _install_text_pipeline(monkeypatch, pages)
    monkeypatch.setattr(settings, "index_stale_seconds", 5)
    monkeypatch.setattr(settings, "index_max_attempts", 3)

    upload = tmp_path / "uploads" / "doc-race-race.pdf"
    upload.write_bytes(b"%PDF-1.4\n%race\n")

    store = get_store()
    store.write_status(
        "doc-race",
        file_name="race.pdf",
        status="indexing",
        index_attempts=0,
    )
    store.statuses["doc-race"]["updated_at"] = datetime.now(UTC) - timedelta(
        seconds=60
    )

    # User deletes the document right before watchdog runs.
    documents.delete_document("doc-race", store=store)
    assert documents.recover_stalled_documents(store=store) == []
    assert store.read_status("doc-race") is None
    _assert_clean_chunks("doc-race", 0)
