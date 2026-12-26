"""Offline tests for the storage interface.

`MemoryStore` implements the same contract as `PostgresStore`, so these tests
pin the behaviour both backends must share: status defaults/upserts, chunk
replacement, embedding validation, similarity ordering and deletes.
"""

from __future__ import annotations

import pytest
from app.services.store import MemoryStore
from langchain_core.documents import Document


def make_doc(text: str, page: int = 1, chunk: int = 0) -> Document:
    return Document(
        page_content=text,
        metadata={
            "document_id": "doc",
            "page_number": page,
            "chunk_index": chunk,
            "source_label": f"p. {page}, chunk {chunk + 1}",
        },
    )


def test_status_roundtrip_fills_defaults():
    store = MemoryStore()
    store.write_status("doc", file_name="a.pdf", status="queued")

    record = store.read_status("doc")

    assert record["status"] == "queued"
    assert record["chunks_indexed"] is None
    assert record["ocr_used"] is False
    assert record["ocr_provider"] is None
    assert record["key_points"] == []
    assert record["quiz"] == []


def test_write_status_upserts_instead_of_duplicating():
    store = MemoryStore()
    store.write_status("doc", file_name="a.pdf", status="indexing")
    store.write_status(
        "doc", file_name="a.pdf", status="ready", chunks_indexed=4
    )

    assert store.read_status("doc")["status"] == "ready"
    assert store.read_status("doc")["chunks_indexed"] == 4
    assert len(store.statuses) == 1


def test_unknown_document_reads_as_none():
    assert MemoryStore().read_status("missing") is None


def test_replace_chunks_replaces_the_previous_index():
    store = MemoryStore()
    store.replace_chunks("doc", [make_doc("old")], [[1.0, 0.0]])
    store.replace_chunks(
        "doc", [make_doc("new a", chunk=0), make_doc("new b", chunk=1)], [[1.0, 0.0], [0.0, 1.0]]
    )

    assert store.count_chunks("doc") == 2
    assert [doc.page_content for doc, _ in store.chunks["doc"]] == ["new a", "new b"]


def test_replace_chunks_rejects_mismatched_lengths():
    store = MemoryStore()

    with pytest.raises(ValueError, match="embeddings for"):
        store.replace_chunks("doc", [make_doc("a")], [])


def test_similarity_search_orders_by_cosine_and_limits():
    store = MemoryStore()
    store.replace_chunks(
        "doc",
        [make_doc("exact"), make_doc("near"), make_doc("orthogonal")],
        [[1.0, 0.0], [0.9, 0.1], [0.0, 1.0]],
    )

    results = store.similarity_search("doc", [1.0, 0.0], 2)

    assert [doc.page_content for doc in results] == ["exact", "near"]


def test_delete_removes_status_and_chunks():
    store = MemoryStore()
    store.write_status("doc", file_name="a.pdf", status="ready", chunks_indexed=1)
    store.replace_chunks("doc", [make_doc("a")], [[1.0, 0.0]])

    store.delete_document("doc")

    assert store.read_status("doc") is None
    assert store.count_chunks("doc") == 0


def test_status_records_and_updates_index_attempts():
    store = MemoryStore()
    store.write_status("doc", file_name="a.pdf", status="queued", index_attempts=1)
    assert store.read_status("doc")["index_attempts"] == 1

    # write_status without index_attempts retains existing attempt count
    store.write_status("doc", file_name="a.pdf", status="indexing")
    assert store.read_status("doc")["index_attempts"] == 1

    store.write_status("doc", file_name="a.pdf", status="queued", index_attempts=2)
    assert store.read_status("doc")["index_attempts"] == 2


def test_list_stalled_filters_by_status_and_time():
    from datetime import UTC, datetime, timedelta

    store = MemoryStore()
    now = datetime.now(UTC)
    cutoff = now - timedelta(seconds=60)

    store.write_status("old_indexing", file_name="a.pdf", status="indexing")
    store.statuses["old_indexing"]["updated_at"] = now - timedelta(seconds=120)

    store.write_status("old_queued", file_name="b.pdf", status="queued")
    store.statuses["old_queued"]["updated_at"] = now - timedelta(seconds=90)

    store.write_status("recent_indexing", file_name="c.pdf", status="indexing")
    store.statuses["recent_indexing"]["updated_at"] = now - timedelta(seconds=10)

    store.write_status("old_ready", file_name="d.pdf", status="ready")
    store.statuses["old_ready"]["updated_at"] = now - timedelta(seconds=120)

    store.write_status("old_failed", file_name="e.pdf", status="failed")
    store.statuses["old_failed"]["updated_at"] = now - timedelta(seconds=120)

    stalled = store.list_stalled(cutoff)
    stalled_ids = {item["document_id"] for item in stalled}
    assert stalled_ids == {"old_indexing", "old_queued"}


def test_memory_hybrid_search_recovers_exact_code_outside_dense_top_k():
    store = MemoryStore()
    chunks = []
    vectors = []
    # 70 noisy chunks so target sits outside both top-32 and stream_k (64).
    for i in range(70):
        chunks.append(make_doc(f"General policy overview section {i}.", page=1, chunk=i))
        vectors.append([1.0, 0.0])
    # Target chunk has orthogonal embedding so dense top-32 completely misses it.
    target = make_doc(
        "Error code ERR-4029 occurs when payload validation fails in Section 14.2(b).",
        page=9,
        chunk=70,
    )
    chunks.append(target)
    vectors.append([0.0, 1.0])

    store.replace_chunks("doc", chunks, vectors)

    dense_only = store.similarity_search("doc", [1.0, 0.0], 32)
    assert all("ERR-4029" not in doc.page_content for doc in dense_only)

    hybrid = store.hybrid_search(
        "doc", "What does ERR-4029 mean in Section 14.2(b)?", [1.0, 0.0], 32
    )
    matches = [doc for doc in hybrid if "ERR-4029" in doc.page_content]
    assert len(matches) == 1
    assert matches[0].metadata["fts_rank"] == 1
    assert matches[0].metadata["dense_rank"] is None
    assert matches[0].metadata["rrf_score"] > 0


def test_memory_hybrid_search_falls_back_to_dense_on_zero_fts_matches():
    store = MemoryStore()
    store.replace_chunks(
        "doc",
        [make_doc("first", chunk=0), make_doc("second", chunk=1)],
        [[1.0, 0.0], [0.5, 0.5]],
    )

    results = store.hybrid_search("doc", "zzzzqqqqxxxx", [1.0, 0.0], 2)

    assert [doc.page_content for doc in results] == ["first", "second"]
    assert results[0].metadata["dense_rank"] == 1
    assert results[0].metadata["fts_rank"] is None


def test_pgvector_version_detection_and_fts_config_validation():
    from app.services.store import (
        _parse_pgvector_version,
        _resolve_fts_config,
        _supports_iterative_scan_version,
    )

    assert _parse_pgvector_version("0.8.0") == (0, 8, 0)
    assert _parse_pgvector_version("0.8.1-rc1") == (0, 8, 1)
    assert _supports_iterative_scan_version("0.8.0") is True
    assert _supports_iterative_scan_version("0.8.2") is True
    assert _supports_iterative_scan_version("0.7.4") is False
    assert _supports_iterative_scan_version(None) is False

    assert _resolve_fts_config("ENGLISH") == "english"
    assert _resolve_fts_config("simple") == "simple"
    with pytest.raises(ValueError, match="Unsupported RAG_FTS_CONFIG"):
        _resolve_fts_config("english; drop table document_chunk;--")


def test_postgres_schema_and_hybrid_search_iterative_scan_gating(monkeypatch, caplog):
    from contextlib import contextmanager

    from app.services.store import PostgresStore

    executed: list[tuple[str, object]] = []

    class _FakeCursor:
        def __init__(self, ext_version: str) -> None:
            self._ext_version = ext_version
            self._last_sql = ""

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def execute(self, sql: str, params=None):
            self._last_sql = sql
            executed.append((sql, params))

        def fetchone(self):
            if "pg_extension" in self._last_sql:
                return (self._ext_version,)
            return None

        def fetchall(self):
            return [
                {
                    "chunk_index": 40,
                    "page_number": 9,
                    "start_index": 0,
                    "source_label": "p. 9, chunk 41",
                    "content": "ERR-4029 timeout handler",
                    "dense_rank": None,
                    "fts_rank": 1,
                    "rrf_score": 1.0 / 61,
                }
            ]

    class _FakeConn:
        def __init__(self, ext_version: str) -> None:
            self._ext_version = ext_version

        def cursor(self, row_factory=None):
            return _FakeCursor(self._ext_version)

    def _make_store(ext_version: str) -> PostgresStore:
        store = PostgresStore("postgresql://fake", 2, fts_config="english")

        @contextmanager
        def _fake_connect(*, register: bool = True):
            yield _FakeConn(ext_version)

        monkeypatch.setattr(store, "_connect", _fake_connect)
        return store

    # pgvector 0.8.0 -> creates search_vector + GIN index and sets iterative_scan
    executed.clear()
    modern = _make_store("0.8.0")
    docs = modern.hybrid_search("doc", "What is ERR-4029?", [1.0, 0.0], 5, rrf_k=60)
    sql_blob = "\n".join(sql for sql, _ in executed).lower()
    assert "add column if not exists search_vector tsvector" in sql_blob
    assert "using gin (search_vector)" in sql_blob
    assert "set local hnsw.iterative_scan = 'relaxed_order'" in sql_blob
    assert "websearch_to_tsquery('english'" in sql_blob
    assert "fts_fallback" in sql_blob
    assert "full outer join" in sql_blob
    assert docs[0].metadata["dense_rank"] is None
    assert docs[0].metadata["fts_rank"] == 1

    # pgvector < 0.8.0 -> skips SET LOCAL and logs warning
    executed.clear()
    caplog.clear()
    legacy = _make_store("0.7.4")
    with caplog.at_level("WARNING"):
        legacy.hybrid_search("doc", "What is ERR-4029?", [1.0, 0.0], 5, rrf_k=60)
    legacy_sql = "\n".join(sql for sql, _ in executed).lower()
    assert "set local hnsw.iterative_scan" not in legacy_sql
    assert "does not support hnsw.iterative_scan" in caplog.text


def test_memory_fts_search_returns_lexical_matches():
    store = MemoryStore()
    store.replace_chunks(
        "doc",
        [
            make_doc("General overview paragraph.", page=1, chunk=0),
            make_doc("Error code ERR-4029 indicates timeout.", page=5, chunk=1),
        ],
        [[1.0, 0.0], [0.0, 1.0]],
    )

    results = store.fts_search("doc", "ERR-4029 timeout", 5)

    assert len(results) == 1
    assert "ERR-4029" in results[0].page_content
    assert results[0].metadata["dense_rank"] is None
    assert results[0].metadata["fts_rank"] == 1
    assert store.fts_search("doc", "zzzzqqqq", 5) == []


def test_postgres_fts_search_uses_strict_and_fallback_sql(monkeypatch):
    from contextlib import contextmanager

    from app.services.store import PostgresStore

    executed: list[tuple[str, object]] = []

    class _FakeCursor:
        def __init__(self) -> None:
            self._last_sql = ""

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def execute(self, sql: str, params=None):
            self._last_sql = sql
            executed.append((sql, params))

        def fetchone(self):
            if "pg_extension" in self._last_sql:
                return ("0.8.0",)
            return None

        def fetchall(self):
            return [
                {
                    "chunk_index": 1,
                    "page_number": 5,
                    "start_index": 0,
                    "source_label": "p. 5, chunk 2",
                    "content": "ERR-4029 timeout",
                    "dense_rank": None,
                    "fts_rank": 1,
                }
            ]

    class _FakeConn:
        def cursor(self, row_factory=None):
            return _FakeCursor()

    store = PostgresStore("postgresql://fake", 2, fts_config="english")

    @contextmanager
    def _fake_connect(*, register: bool = True):
        yield _FakeConn()

    monkeypatch.setattr(store, "_connect", _fake_connect)
    docs = store.fts_search("doc", "What is ERR-4029?", 5)
    sql_blob = "\n".join(sql for sql, _ in executed).lower()
    assert "websearch_to_tsquery('english'" in sql_blob
    assert "fts_fallback" in sql_blob
    assert docs[0].metadata["dense_rank"] is None
    assert docs[0].metadata["fts_rank"] == 1
