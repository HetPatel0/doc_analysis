#!/usr/bin/env python3
"""Phase 4.3 soak and load test harness for Bookify backend.

Runs N concurrent upload -> index -> SSE stream chat -> delete cycles against
either an in-process offline FastAPI app (with deterministic stubs and
MemoryStore) or a live target URL (e.g. Railway staging).

Measures and asserts:
- Index queue completion (all uploaded docs reach ``ready`` without stalling)
- SSE streaming latency (first token / first event and total stream duration)
- DB / store readiness & connection pool health (``/health/ready`` + pool stats)
- Memory growth (``tracemalloc`` heap delta + process RSS)
- Cleanup invariants (deleted documents return 404, no leaked upload files)

Usage:
    # Offline smoke mode (no API keys or Postgres required)
    python scripts/soak_test.py

    # Custom concurrency & iterations
    python scripts/soak_test.py --concurrency 6 --iterations 3 --chats-per-doc 3

    # Against a staging deployment
    python scripts/soak_test.py \\
        --base-url https://bookify-staging.up.railway.app \\
        --secret "$BOOKIFY_API_SECRET" \\
        --concurrency 4 --iterations 2 --max-sse-p95-ms 15000
"""

from __future__ import annotations

import argparse
import gc
import json
import math
import os
import resource
import sys
import tempfile
import threading
import time
import tracemalloc
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import contextmanager
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))


@dataclass(frozen=True)
class SoakConfig:
    base_url: str | None = None
    api_secret: str = ""
    concurrency: int = 4
    iterations: int = 2
    chats_per_doc: int = 2
    index_timeout_seconds: float = 30.0
    poll_interval_seconds: float | None = None
    request_timeout_seconds: float = 30.0
    max_memory_growth_mb: float = 64.0
    max_sse_p95_ms: float = 5000.0
    max_ready_ms: float = 2000.0
    keep_documents: bool = False
    stub_offline_deps: bool = True

    def effective_poll_interval(self) -> float:
        if self.poll_interval_seconds is not None:
            return self.poll_interval_seconds
        return 0.05 if self.base_url is None else 0.5


@dataclass
class SoakReport:
    mode: str
    documents_total: int
    documents_ready: int
    documents_failed: int
    documents_deleted: int
    chats_total: int
    chats_succeeded: int
    chats_failed: int
    readiness_checks_total: int
    readiness_checks_failed: int
    readiness_max_ms: float
    pool_stats_before: dict[str, Any]
    pool_stats_after: dict[str, Any]
    memory_tracemalloc_delta_mb: float
    memory_rss_before_mb: float
    memory_rss_after_mb: float
    upload_ms: dict[str, float]
    index_ms: dict[str, float]
    sse_first_token_ms: dict[str, float]
    sse_total_ms: dict[str, float]
    elapsed_seconds: float
    leaked_files: int = 0
    errors: list[str] = field(default_factory=list)


def _rss_mb() -> float:
    # Linux ru_maxrss is in KiB.
    return round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024.0, 2)


def _latency_summary(samples_ms: list[float]) -> dict[str, float]:
    if not samples_ms:
        return {"min": 0.0, "p50": 0.0, "p95": 0.0, "max": 0.0}
    ordered = sorted(samples_ms)
    n = len(ordered)

    def pct(p: float) -> float:
        idx = max(0, min(n - 1, math.ceil(p * n) - 1))
        return round(ordered[idx], 2)

    return {
        "min": round(ordered[0], 2),
        "p50": pct(0.50),
        "p95": pct(0.95),
        "max": round(ordered[-1], 2),
    }


def parse_sse_events(lines: Iterator[str]) -> list[tuple[str, dict[str, Any]]]:
    """Parse SSE event/data frames from a line iterator."""
    events: list[tuple[str, dict[str, Any]]] = []
    event_name = "message"
    data_lines: list[str] = []

    for raw_line in lines:
        line = raw_line.rstrip("\r\n")
        if not line:
            if data_lines:
                raw_data = "\n".join(data_lines)
                try:
                    payload = json.loads(raw_data)
                except json.JSONDecodeError:
                    payload = {"raw": raw_data}
                events.append((event_name, payload))
                event_name = "message"
                data_lines = []
            continue
        if line.startswith("event:"):
            event_name = line[len("event:") :].strip()
        elif line.startswith("data:"):
            data_lines.append(line[len("data:") :].strip())

    if data_lines:
        raw_data = "\n".join(data_lines)
        try:
            payload = json.loads(raw_data)
        except json.JSONDecodeError:
            payload = {"raw": raw_data}
        events.append((event_name, payload))

    return events


def _sample_text_payload(worker_id: int, iteration: int) -> bytes:
    lines = [
        f"Bookify Soak Test Document worker={worker_id} iteration={iteration}",
        "",
        "Section 1: Architecture Overview.",
        (
            "Bookify stores document chunks and 1024-dimensional embeddings in "
            "Postgres with pgvector, while uploaded files live on the backend "
            "storage volume. Hybrid retrieval fuses dense vector search with BM25 "
            "via reciprocal rank fusion."
        ),
        "",
        "Section 2: Reliability Guarantees.",
        (
            "The backend uses a psycopg connection pool for Neon, an indexing "
            "watchdog for stalled jobs, and deletion tombstones to avoid orphaned "
            "chunks when a document is deleted mid-index."
        ),
    ]
    return ("\n".join(lines) + "\n").encode("utf-8")


@contextmanager
def _offline_environment():
    """Isolate storage, use MemoryStore, and stub LLM/embeddings for offline runs."""
    from app import dependencies as deps
    from app.config import settings
    from app.services import documents, insights
    from app.services import store as store_mod
    from langchain_core.documents import Document

    class _StubLoader:
        def __init__(self, path: str) -> None:
            self.path = path

        def load(self) -> list[Document]:
            text = Path(self.path).read_text(encoding="utf-8", errors="replace")
            return [Document(page_content=text, metadata={"page": 1})]

    class _StubSplitter:
        def __init__(self, **kwargs: Any) -> None:
            self.kwargs = kwargs

        @classmethod
        def from_tiktoken_encoder(cls, **kwargs: Any) -> _StubSplitter:
            return cls(**kwargs)

        def split_documents(self, docs: list[Document]) -> list[Document]:
            out: list[Document] = []
            for doc in docs:
                for idx, para in enumerate(doc.page_content.split("\n\n")):
                    cleaned = para.strip()
                    if cleaned:
                        out.append(
                            Document(
                                page_content=cleaned,
                                metadata={**doc.metadata, "chunk_index": idx},
                            )
                        )
            return out or list(docs)

    class _StubEmbeddings:
        def _vec(self, text: str) -> list[float]:
            length = float(len(text))
            vowels = float(sum(1 for ch in text.lower() if ch in "aeiou"))
            return [length, vowels, float(len(text.split())), 1.0]

        def embed_documents(self, texts: list[str]) -> list[list[float]]:
            return [self._vec(t) for t in texts]

        def embed_query(self, text: str) -> list[float]:
            return self._vec(text)

    class _StubPrompt:
        def invoke(self, values: dict[str, Any]) -> str:
            return f"Q: {values.get('question', '')}\nC: {values.get('context', '')}"

    class _Chunk:
        def __init__(self, content: str) -> None:
            self.content = content

    class _StubLLM:
        def invoke(self, _prompt: Any) -> _Chunk:
            return _Chunk("Soak test response summarizing the retrieved context.")

        def stream(self, _prompt: Any) -> Iterator[_Chunk]:
            for token in ("Soak ", "test ", "streaming ", "response."):
                yield _Chunk(token)

    with tempfile.TemporaryDirectory(prefix="bookify-soak-") as tmpdir:
        tmp = Path(tmpdir)
        uploads = tmp / "uploads"
        vectorstores = tmp / "vectorstores"
        uploads.mkdir()
        vectorstores.mkdir()

        orig = {
            "uploads_dir": settings.uploads_dir,
            "vectorstores_dir": settings.vectorstores_dir,
            "store_backend": settings.store_backend,
            "query_rewrite": settings.query_rewrite,
            "warm_on_startup": settings.warm_on_startup,
            "index_auto_retry": settings.index_auto_retry,
            "get_indexing_dependencies": deps.get_indexing_dependencies,
            "get_embedding_model": deps.get_embedding_model,
            "get_prompt": deps.get_prompt,
            "get_llm": deps.get_llm,
            "generate_insights": insights.generate_insights,
            "deleted_documents": documents._deleted_documents,
        }

        settings.uploads_dir = uploads
        settings.vectorstores_dir = vectorstores
        settings.store_backend = "memory"
        settings.query_rewrite = False
        settings.warm_on_startup = False
        settings.index_auto_retry = False
        documents._deleted_documents = {}
        documents._clear_file_metadata_cache()
        store_mod.set_store(store_mod.MemoryStore())

        deps.get_indexing_dependencies = lambda: (_StubLoader, _StubSplitter)
        deps.get_embedding_model = lambda: _StubEmbeddings()
        deps.get_prompt = lambda: _StubPrompt()
        deps.get_llm = lambda: _StubLLM()
        insights.generate_insights = lambda _text, **_kw: {
            "summary": "Soak test summary.",
            "key_points": ["Point 1"],
            "action_items": ["Action 1"],
            "quiz": [{"question": "Q1?", "answer": "A1."}],
            "insights_status": "ready",
        }

        try:
            yield uploads
        finally:
            settings.uploads_dir = orig["uploads_dir"]
            settings.vectorstores_dir = orig["vectorstores_dir"]
            settings.store_backend = orig["store_backend"]
            settings.query_rewrite = orig["query_rewrite"]
            settings.warm_on_startup = orig["warm_on_startup"]
            settings.index_auto_retry = orig["index_auto_retry"]
            deps.get_indexing_dependencies = orig["get_indexing_dependencies"]
            deps.get_embedding_model = orig["get_embedding_model"]
            deps.get_prompt = orig["get_prompt"]
            deps.get_llm = orig["get_llm"]
            insights.generate_insights = orig["generate_insights"]
            documents._deleted_documents = orig["deleted_documents"]
            documents._clear_file_metadata_cache()
            store_mod.set_store(None)


def _run_worker(
    worker_id: int,
    config: SoakConfig,
    client_factory: Any,
    metrics_lock: threading.Lock,
    metrics: dict[str, Any],
) -> None:
    poll_interval = config.effective_poll_interval()
    with client_factory() as client:
        for iteration in range(config.iterations):
            doc_id: str | None = None
            try:
                # 1. Upload
                payload = _sample_text_payload(worker_id, iteration)
                t0 = time.perf_counter()
                upload_resp = client.post(
                    "/upload",
                    files={
                        "file": (
                            f"soak-w{worker_id}-i{iteration}.txt",
                            payload,
                            "text/plain",
                        )
                    },
                )
                upload_ms = (time.perf_counter() - t0) * 1000.0
                if upload_resp.status_code != 200:
                    raise RuntimeError(
                        f"upload failed ({upload_resp.status_code}): {upload_resp.text}"
                    )
                upload_body = upload_resp.json()
                doc_id = upload_body["document_id"]
                with metrics_lock:
                    metrics["upload_ms"].append(upload_ms)

                # 2. Poll until index queue completes
                idx_start = time.perf_counter()
                deadline = idx_start + config.index_timeout_seconds
                status_value = upload_body.get("status", "queued")
                while True:
                    status_resp = client.get(f"/documents/{doc_id}")
                    if status_resp.status_code != 200:
                        raise RuntimeError(
                            f"status check failed ({status_resp.status_code}): "
                            f"{status_resp.text}"
                        )
                    status_body = status_resp.json()
                    status_value = status_body["status"]
                    if status_value == "ready":
                        break
                    if status_value == "failed":
                        raise RuntimeError(
                            f"document {doc_id} failed indexing: "
                            f"{status_body.get('error')}"
                        )
                    if time.perf_counter() > deadline:
                        raise TimeoutError(
                            f"document {doc_id} timed out in status={status_value}"
                        )
                    time.sleep(poll_interval)

                index_ms = (time.perf_counter() - idx_start) * 1000.0
                with metrics_lock:
                    metrics["index_ms"].append(index_ms)
                    metrics["documents_ready"] += 1

                # 3. Run SSE streaming chats against the indexed document
                for chat_idx in range(config.chats_per_doc):
                    chat_start = time.perf_counter()
                    first_token_ms: float | None = None
                    saw_sources = False
                    saw_done = False
                    stream_error: str | None = None

                    with client.stream(
                        "POST",
                        "/chat/stream",
                        json={
                            "document_id": doc_id,
                            "message": (
                                f"Summarize reliability guarantees (turn {chat_idx})."
                            ),
                            "history": [],
                        },
                    ) as resp:
                        if resp.status_code != 200:
                            body = resp.read().decode("utf-8", errors="replace")
                            raise RuntimeError(
                                f"chat/stream failed ({resp.status_code}): {body}"
                            )
                        for event_name, ev_payload in parse_sse_events(
                            resp.iter_lines()
                        ):
                            if event_name == "sources":
                                saw_sources = True
                            elif event_name == "token":
                                if first_token_ms is None:
                                    first_token_ms = (
                                        time.perf_counter() - chat_start
                                    ) * 1000.0
                            elif event_name == "done":
                                saw_done = True
                            elif event_name == "error":
                                stream_error = str(
                                    ev_payload.get("detail", "unknown SSE error")
                                )

                    total_ms = (time.perf_counter() - chat_start) * 1000.0
                    if stream_error:
                        raise RuntimeError(f"SSE error event: {stream_error}")
                    if not saw_sources or not saw_done:
                        raise RuntimeError(
                            f"incomplete SSE stream (sources={saw_sources}, "
                            f"done={saw_done})"
                        )

                    with metrics_lock:
                        metrics["chats_succeeded"] += 1
                        metrics["sse_total_ms"].append(total_ms)
                        if first_token_ms is not None:
                            metrics["sse_first_token_ms"].append(first_token_ms)

                # 4. Readiness probe under load
                r_start = time.perf_counter()
                ready_resp = client.get("/health/ready")
                ready_ms = (time.perf_counter() - r_start) * 1000.0
                with metrics_lock:
                    metrics["readiness_checks_total"] += 1
                    metrics["readiness_max_ms"] = max(
                        metrics["readiness_max_ms"], ready_ms
                    )
                    if ready_resp.status_code != 200:
                        metrics["readiness_checks_failed"] += 1
                        metrics["errors"].append(
                            f"/health/ready returned {ready_resp.status_code}"
                        )

                # 5. Cleanup
                if not config.keep_documents and doc_id is not None:
                    del_resp = client.delete(f"/documents/{doc_id}")
                    if del_resp.status_code != 200:
                        raise RuntimeError(
                            f"delete failed ({del_resp.status_code}): {del_resp.text}"
                        )
                    after_resp = client.get(f"/documents/{doc_id}")
                    if after_resp.status_code != 404:
                        raise RuntimeError(
                            f"deleted doc {doc_id} still returned "
                            f"{after_resp.status_code}"
                        )
                    with metrics_lock:
                        metrics["documents_deleted"] += 1

            except Exception as exc:
                with metrics_lock:
                    metrics["errors"].append(f"w{worker_id}-i{iteration}: {exc}")
                    if doc_id is None or "timed out" in str(exc) or "failed indexing" in str(exc):
                        metrics["documents_failed"] += 1


def run_soak_test(config: SoakConfig) -> SoakReport:
    """Execute the soak test and return a structured report."""
    import httpx

    headers: dict[str, str] = {}
    if config.api_secret:
        headers["X-Bookify-Secret"] = config.api_secret

    @contextmanager
    def _null_ctx():
        yield None

    env_ctx = (
        _offline_environment()
        if config.base_url is None and config.stub_offline_deps
        else _null_ctx()
    )

    with env_ctx as uploads_dir:
        if config.base_url is None:
            from app.services.store import get_store
            from fastapi.testclient import TestClient
            from main import app

            pool_before = get_store().pool_stats()

            def client_factory():
                return TestClient(app, headers=headers)
        else:
            pool_before = {"mode": "remote"}
            base_url = config.base_url.rstrip("/")

            def client_factory():
                return httpx.Client(
                    base_url=base_url,
                    headers=headers,
                    timeout=config.request_timeout_seconds,
                )

        gc.collect()
        tracemalloc.start()
        snap_before = tracemalloc.take_snapshot()
        rss_before = _rss_mb()

        metrics_lock = threading.Lock()
        metrics: dict[str, Any] = {
            "documents_ready": 0,
            "documents_failed": 0,
            "documents_deleted": 0,
            "chats_succeeded": 0,
            "chats_failed": 0,
            "readiness_checks_total": 0,
            "readiness_checks_failed": 0,
            "readiness_max_ms": 0.0,
            "upload_ms": [],
            "index_ms": [],
            "sse_first_token_ms": [],
            "sse_total_ms": [],
            "errors": [],
        }

        started = time.perf_counter()

        # Pre-flight readiness check
        with client_factory() as pre_client:
            r0 = time.perf_counter()
            pre_ready = pre_client.get("/health/ready")
            pre_ms = (time.perf_counter() - r0) * 1000.0
            metrics["readiness_checks_total"] += 1
            metrics["readiness_max_ms"] = max(metrics["readiness_max_ms"], pre_ms)
            if pre_ready.status_code != 200:
                metrics["readiness_checks_failed"] += 1
                metrics["errors"].append(
                    f"pre-flight /health/ready returned {pre_ready.status_code}"
                )

        with ThreadPoolExecutor(max_workers=config.concurrency) as pool:
            futures = [
                pool.submit(
                    _run_worker,
                    worker_id,
                    config,
                    client_factory,
                    metrics_lock,
                    metrics,
                )
                for worker_id in range(config.concurrency)
            ]
            for fut in as_completed(futures):
                fut.result()

        elapsed = time.perf_counter() - started
        gc.collect()
        snap_after = tracemalloc.take_snapshot()
        tracemalloc.stop()
        rss_after = _rss_mb()

        diffs = snap_after.compare_to(snap_before, "lineno")
        net_bytes = sum(stat.size_diff for stat in diffs)
        delta_mb = round(max(0.0, net_bytes / (1024.0 * 1024.0)), 3)

        if config.base_url is None:
            from app.services.store import get_store

            pool_after = get_store().pool_stats()
            leaked_files = (
                len(list(uploads_dir.iterdir())) if uploads_dir is not None else 0
            )
        else:
            pool_after = {"mode": "remote"}
            leaked_files = 0

        docs_total = config.concurrency * config.iterations
        chats_total = docs_total * config.chats_per_doc
        chats_failed = max(0, chats_total - metrics["chats_succeeded"])

        return SoakReport(
            mode="offline" if config.base_url is None else "remote",
            documents_total=docs_total,
            documents_ready=metrics["documents_ready"],
            documents_failed=metrics["documents_failed"],
            documents_deleted=metrics["documents_deleted"],
            chats_total=chats_total,
            chats_succeeded=metrics["chats_succeeded"],
            chats_failed=chats_failed,
            readiness_checks_total=metrics["readiness_checks_total"],
            readiness_checks_failed=metrics["readiness_checks_failed"],
            readiness_max_ms=round(metrics["readiness_max_ms"], 2),
            pool_stats_before=pool_before,
            pool_stats_after=pool_after,
            memory_tracemalloc_delta_mb=delta_mb,
            memory_rss_before_mb=rss_before,
            memory_rss_after_mb=rss_after,
            upload_ms=_latency_summary(metrics["upload_ms"]),
            index_ms=_latency_summary(metrics["index_ms"]),
            sse_first_token_ms=_latency_summary(metrics["sse_first_token_ms"]),
            sse_total_ms=_latency_summary(metrics["sse_total_ms"]),
            elapsed_seconds=round(elapsed, 3),
            leaked_files=leaked_files,
            errors=metrics["errors"],
        )


def assert_soak_invariants(report: SoakReport, config: SoakConfig) -> list[str]:
    """Return a list of invariant violations (empty when all checks pass)."""
    violations: list[str] = []
    if report.errors:
        violations.append(f"unexpected errors ({len(report.errors)}): {report.errors[:3]}")
    if report.documents_ready != report.documents_total or report.documents_failed != 0:
        violations.append(
            f"index queue incomplete: ready={report.documents_ready}/"
            f"{report.documents_total}, failed={report.documents_failed}"
        )
    if report.chats_succeeded != report.chats_total or report.chats_failed != 0:
        violations.append(
            f"chats incomplete: succeeded={report.chats_succeeded}/"
            f"{report.chats_total}, failed={report.chats_failed}"
        )
    if report.readiness_checks_failed > 0:
        violations.append(
            f"readiness failures: {report.readiness_checks_failed}/"
            f"{report.readiness_checks_total}"
        )
    if report.readiness_max_ms > config.max_ready_ms:
        violations.append(
            f"readiness latency {report.readiness_max_ms}ms > "
            f"{config.max_ready_ms}ms"
        )
    if not config.keep_documents:
        if report.documents_deleted != report.documents_total:
            violations.append(
                f"delete incomplete: deleted={report.documents_deleted}/"
                f"{report.documents_total}"
            )
        if report.leaked_files > 0:
            violations.append(f"leaked upload files on disk: {report.leaked_files}")
    if report.memory_tracemalloc_delta_mb > config.max_memory_growth_mb:
        violations.append(
            f"memory growth {report.memory_tracemalloc_delta_mb}MB > "
            f"{config.max_memory_growth_mb}MB"
        )
    if report.chats_total > 0 and report.sse_total_ms["p95"] > config.max_sse_p95_ms:
        violations.append(
            f"SSE p95 latency {report.sse_total_ms['p95']}ms > "
            f"{config.max_sse_p95_ms}ms"
        )
    return violations


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Bookify Phase 4.3 soak/load test harness."
    )
    parser.add_argument(
        "--base-url",
        default=None,
        help="Target backend URL (omit for offline in-process smoke mode).",
    )
    parser.add_argument(
        "--secret",
        default=os.getenv("BOOKIFY_API_SECRET", ""),
        help="Shared X-Bookify-Secret header (defaults to BOOKIFY_API_SECRET).",
    )
    parser.add_argument("--concurrency", type=int, default=4)
    parser.add_argument("--iterations", type=int, default=2)
    parser.add_argument("--chats-per-doc", type=int, default=2)
    parser.add_argument("--index-timeout", type=float, default=30.0)
    parser.add_argument("--max-memory-growth-mb", type=float, default=64.0)
    parser.add_argument("--max-sse-p95-ms", type=float, default=5000.0)
    parser.add_argument("--max-ready-ms", type=float, default=2000.0)
    parser.add_argument("--keep-documents", action="store_true")
    parser.add_argument("--json", action="store_true", help="Print JSON report only.")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    config = SoakConfig(
        base_url=args.base_url,
        api_secret=args.secret,
        concurrency=args.concurrency,
        iterations=args.iterations,
        chats_per_doc=args.chats_per_doc,
        index_timeout_seconds=args.index_timeout,
        max_memory_growth_mb=args.max_memory_growth_mb,
        max_sse_p95_ms=args.max_sse_p95_ms,
        max_ready_ms=args.max_ready_ms,
        keep_documents=args.keep_documents,
    )
    report = run_soak_test(config)
    violations = assert_soak_invariants(report, config)

    if args.json:
        print(json.dumps({"report": asdict(report), "violations": violations}, indent=2))
    else:
        print(
            f"Soak test ({report.mode}) finished in {report.elapsed_seconds}s: "
            f"docs={report.documents_ready}/{report.documents_total}, "
            f"chats={report.chats_succeeded}/{report.chats_total}, "
            f"ready_ok={report.readiness_checks_total - report.readiness_checks_failed}/"
            f"{report.readiness_checks_total} (max {report.readiness_max_ms}ms), "
            f"mem_delta={report.memory_tracemalloc_delta_mb}MB, "
            f"sse_p95={report.sse_total_ms['p95']}ms"
        )
        if violations:
            print("FAIL:", "; ".join(violations), file=sys.stderr)
        else:
            print("PASS: all soak invariants satisfied.")

    return 1 if violations else 0


if __name__ == "__main__":
    raise SystemExit(main())
