"""Offline tests for the Phase 4.3 soak/load harness and concurrency invariants."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from unittest.mock import MagicMock

from app.services.store import MemoryStore, PostgresStore
from langchain_core.documents import Document
from scripts.soak_test import (
    SoakConfig,
    SoakReport,
    assert_soak_invariants,
    parse_sse_events,
    run_soak_test,
)


def test_soak_offline_smoke_passes_all_invariants():
    config = SoakConfig(
        concurrency=4,
        iterations=2,
        chats_per_doc=2,
        max_memory_growth_mb=64.0,
        max_sse_p95_ms=5000.0,
        max_ready_ms=2000.0,
    )
    report = run_soak_test(config)
    violations = assert_soak_invariants(report, config)

    assert violations == [], f"Soak invariants failed: {violations}"
    assert report.mode == "offline"
    assert report.documents_total == 8
    assert report.documents_ready == 8
    assert report.documents_failed == 0
    assert report.documents_deleted == 8
    assert report.chats_total == 16
    assert report.chats_succeeded == 16
    assert report.chats_failed == 0
    assert report.readiness_checks_failed == 0
    assert report.leaked_files == 0
    assert report.pool_stats_after.get("documents") == 0


def test_soak_invariants_detect_violations():
    config = SoakConfig(
        concurrency=2,
        iterations=1,
        chats_per_doc=1,
        max_memory_growth_mb=10.0,
        max_sse_p95_ms=100.0,
        max_ready_ms=50.0,
    )
    bad_report = SoakReport(
        mode="offline",
        documents_total=2,
        documents_ready=1,
        documents_failed=1,
        documents_deleted=1,
        chats_total=2,
        chats_succeeded=1,
        chats_failed=1,
        readiness_checks_total=3,
        readiness_checks_failed=1,
        readiness_max_ms=120.0,
        pool_stats_before={"mode": "memory"},
        pool_stats_after={"mode": "memory"},
        memory_tracemalloc_delta_mb=25.0,
        memory_rss_before_mb=100.0,
        memory_rss_after_mb=125.0,
        upload_ms={"min": 1.0, "p50": 2.0, "p95": 3.0, "max": 3.0},
        index_ms={"min": 1.0, "p50": 2.0, "p95": 3.0, "max": 3.0},
        sse_first_token_ms={"min": 1.0, "p50": 2.0, "p95": 3.0, "max": 3.0},
        sse_total_ms={"min": 10.0, "p50": 50.0, "p95": 250.0, "max": 250.0},
        elapsed_seconds=1.0,
        leaked_files=2,
        errors=["boom"],
    )
    violations = assert_soak_invariants(bad_report, config)
    joined = "\n".join(violations)
    assert "unexpected errors" in joined
    assert "index queue incomplete" in joined
    assert "chats incomplete" in joined
    assert "readiness failures" in joined
    assert "readiness latency" in joined
    assert "delete incomplete" in joined
    assert "leaked upload files" in joined
    assert "memory growth" in joined
    assert "SSE p95 latency" in joined


def test_parse_sse_events_handles_frames_and_errors():
    lines = iter(
        [
            "event: sources",
            'data: {"sources": ["p. 1"], "citations": []}',
            "",
            "event: token",
            'data: {"token": "hello "}',
            "",
            "event: error",
            'data: {"detail": "rate limited"}',
            "",
            "event: done",
            "data: {}",
            "",
        ]
    )
    events = parse_sse_events(lines)
    assert events == [
        ("sources", {"sources": ["p. 1"], "citations": []}),
        ("token", {"token": "hello "}),
        ("error", {"detail": "rate limited"}),
        ("done", {}),
    ]


def test_memory_store_thread_safety_under_concurrent_rw():
    store = MemoryStore()

    def worker(idx: int) -> None:
        for step in range(15):
            doc_id = f"doc-{idx}-{step}"
            store.write_status(doc_id, file_name=f"{doc_id}.txt", status="queued")
            store.set_updated_at(doc_id, datetime.now(UTC) - timedelta(seconds=120))
            _ = store.list_stalled(datetime.now(UTC))
            store.replace_chunks(
                doc_id,
                [Document(page_content="hello", metadata={"chunk_index": 0})],
                [[1.0, 0.0]],
            )
            hits = store.similarity_search(doc_id, [1.0, 0.0], 1)
            assert len(hits) == 1
            store.write_status(
                doc_id, file_name=f"{doc_id}.txt", status="ready", chunks_indexed=1
            )
            store.delete_document(doc_id)

    with ThreadPoolExecutor(max_workers=6) as pool:
        futures = [pool.submit(worker, i) for i in range(6)]
        for fut in futures:
            fut.result()

    assert store.pool_stats() == {"mode": "memory", "documents": 0}


def test_postgres_store_pool_stats_reports_mode():
    pg = PostgresStore("postgresql://unused", 1024)
    assert pg.pool_stats() == {"mode": "uninitialized"}

    mock_pool = MagicMock()
    mock_pool.get_stats.return_value = {"pool_size": 5, "pool_available": 4}
    pg._pool = mock_pool
    assert pg.pool_stats() == {"mode": "pool", "pool_size": 5, "pool_available": 4}
