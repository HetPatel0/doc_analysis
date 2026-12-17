"""Durable RAG storage: document status + chunks/embeddings.

Phase 3.1 replaces per-document Chroma directories on the Railway volume with
Postgres + pgvector on Neon. Two tables are owned by the backend:

``document_index``
    One row per document: the status the API serves (queued/indexing/ready/
    failed), indexed chunk count, error, and the upload-time insights.

``document_chunk``
    One row per chunk: text, page, source label and a ``vector(1024)`` embedding
    (Mistral ``mistral-embed``). Similarity search orders by cosine distance.

The schema is created lazily and idempotently, so a fresh Neon database works
without a separate migration step. ``MemoryStore`` exists so the offline test
suite can exercise the same interface without a database.
"""

from __future__ import annotations

import json
import threading
import time
from collections import defaultdict
from contextlib import contextmanager
from datetime import UTC, datetime
from typing import Any, Protocol

from langchain_core.documents import Document

from app.config import settings
from app.services.primitives import cosine_similarity, ensure_utc

STATUS_FIELDS = (
    "document_id",
    "file_name",
    "source_kind",
    "mime_type",
    "status",
    "chunks_indexed",
    "error",
    "summary",
    "key_points",
    "action_items",
    "quiz",
    "ocr_used",
    "ocr_provider",
    "insights_status",
    "index_attempts",
    "updated_at",
)


class Store(Protocol):
    """Storage interface shared by the Postgres and in-memory implementations."""

    def write_status(
        self,
        document_id: str,
        *,
        file_name: str,
        status: str,
        source_kind: str = "pdf",
        mime_type: str = "application/pdf",
        chunks_indexed: int | None = None,
        error: str | None = None,
        summary: str | None = None,
        key_points: list[str] | None = None,
        action_items: list[str] | None = None,
        quiz: list[dict[str, str]] | None = None,
        ocr_used: bool = False,
        ocr_provider: str | None = None,
        insights_status: str = "pending",
        index_attempts: int | None = None,
    ) -> None: ...

    def read_status(self, document_id: str) -> dict[str, Any] | None: ...

    def list_stalled(self, stale_before: datetime) -> list[dict[str, Any]]: ...

    def advisory_lock(self, lock_id: int): ...

    def ping(self) -> None: ...

    def pool_stats(self) -> dict[str, Any]: ...

    def replace_chunks(
        self,
        document_id: str,
        chunks: list[Document],
        embeddings: list[list[float]],
    ) -> None: ...

    def similarity_search(
        self, document_id: str, query_embedding: list[float], k: int
    ) -> list[Document]: ...

    def count_chunks(self, document_id: str) -> int: ...

    def list_chunks(self, document_id: str) -> list[dict[str, Any]]: ...

    def delete_document(self, document_id: str) -> None: ...


def _status_row(
    document_id: str,
    *,
    file_name: str,
    status: str,
    source_kind: str = "pdf",
    mime_type: str = "application/pdf",
    chunks_indexed: int | None = None,
    error: str | None = None,
    summary: str | None = None,
    key_points: list[str] | None = None,
    action_items: list[str] | None = None,
    quiz: list[dict[str, str]] | None = None,
    ocr_used: bool = False,
    ocr_provider: str | None = None,
    insights_status: str = "pending",
    index_attempts: int | None = None,
) -> dict[str, Any]:
    return {
        "document_id": document_id,
        "file_name": file_name,
        "source_kind": source_kind,
        "mime_type": mime_type,
        "status": status,
        "chunks_indexed": chunks_indexed,
        "error": error,
        "summary": summary,
        "key_points": key_points or [],
        "action_items": action_items or [],
        "quiz": quiz or [],
        "ocr_used": ocr_used,
        "ocr_provider": ocr_provider,
        "insights_status": insights_status,
        "index_attempts": index_attempts if index_attempts is not None else 0,
        "updated_at": datetime.now(UTC),
    }


def _ensure_pg_schema(conn: Any, embedding_dim: int) -> None:
    """Create pgvector extension, tables, and idempotent column migrations."""
    dim = int(embedding_dim)
    with conn.cursor() as cur:
        cur.execute("create extension if not exists vector")
        cur.execute(
            """
            create table if not exists document_index (
                document_id text primary key,
                file_name text not null,
                source_kind text not null default 'pdf',
                mime_type text not null default 'application/pdf',
                status text not null,
                chunks_indexed integer,
                error text,
                summary text,
                key_points jsonb not null default '[]'::jsonb,
                action_items jsonb not null default '[]'::jsonb,
                quiz jsonb not null default '[]'::jsonb,
                ocr_used boolean not null default false,
                ocr_provider text,
                insights_status text not null default 'pending',
                updated_at timestamptz not null default now()
            )
            """
        )
        cur.execute(
            """
            alter table document_index
                add column if not exists insights_status
                text not null default 'pending'
            """
        )
        cur.execute(
            """
            alter table document_index
                add column if not exists source_kind
                text not null default 'pdf'
            """
        )
        cur.execute(
            """
            alter table document_index
                add column if not exists mime_type
                text not null default 'application/pdf'
            """
        )
        cur.execute(
            """
            alter table document_index
                add column if not exists index_attempts
                integer not null default 0
            """
        )
        cur.execute(
            f"""
            create table if not exists document_chunk (
                id bigserial primary key,
                document_id text not null,
                chunk_index integer not null,
                page_number integer,
                start_index integer,
                source_label text not null,
                content text not null,
                embedding vector({dim}) not null,
                unique (document_id, chunk_index)
            )
            """
        )
        cur.execute(
            """
            alter table document_chunk
                add column if not exists start_index integer
            """
        )
        cur.execute(
            """
            create index if not exists document_chunk_document_idx
                on document_chunk (document_id)
            """
        )
        cur.execute(
            """
            create index if not exists document_chunk_embedding_idx
                on document_chunk using hnsw (embedding vector_cosine_ops)
            """
        )


class PostgresStore:
    """pgvector-backed store used in production and by the eval harness."""

    def __init__(self, database_url: str, embedding_dim: int) -> None:
        self._url = database_url
        self._embedding_dim = embedding_dim
        self._schema_ready = False
        self._lock = threading.Lock()
        self._pool = None
        self._pool_lock = threading.Lock()
        # Status rows change rarely (queued -> indexing -> ready). Caching them
        # in-process avoids paying a Neon round-trip on every status poll,
        # workspace snapshot, and PDF file request. Local writes invalidate the
        # entry immediately; short TTLs bound staleness across workers.
        self._status_cache: dict[str, tuple[float, dict[str, Any]]] = {}
        self._status_cache_lock = threading.Lock()

    @staticmethod
    def _status_cache_ttl(record: dict[str, Any]) -> float:
        status = record.get("status")
        if status == "failed":
            return 30.0
        if status == "ready" and record.get("insights_status") in {
            "ready",
            "unavailable",
            "failed",
        }:
            return 30.0
        return 5.0

    def _cache_status(self, document_id: str, record: dict[str, Any]) -> None:
        expires_at = time.monotonic() + self._status_cache_ttl(record)
        with self._status_cache_lock:
            self._status_cache[document_id] = (expires_at, dict(record))

    def _invalidate_status(self, document_id: str) -> None:
        with self._status_cache_lock:
            self._status_cache.pop(document_id, None)

    # -- connection / schema -------------------------------------------------

    def _ensure_pool(self):
        """Create the psycopg pool once the vector extension exists.

        Registering the pgvector adapter fails before ``ensure_schema`` has run,
        so the pool is only created after schema setup. If ``psycopg_pool`` is
        not installed we fall back to one connection per operation, which keeps
        the offline test path and older environments working.
        """
        if self._pool is not None:
            return self._pool

        with self._pool_lock:
            if self._pool is not None:
                return self._pool

            try:
                from psycopg_pool import ConnectionPool
            except ImportError:
                return None

            def configure(conn) -> None:
                from pgvector.psycopg import register_vector

                register_vector(conn)

            self._pool = ConnectionPool(
                self._url,
                min_size=1,
                max_size=5,
                kwargs={"prepare_threshold": None, "connect_timeout": 15},
                configure=configure,
                # Neon drops idle connections when compute suspends, so validate
                # the socket before handing it out. This is one cheap round-trip
                # on an open connection versus a full TLS/PgBouncer handshake.
                check=ConnectionPool.check_connection,
                open=True,
                name="bookify-pg",
            )

        return self._pool

    @contextmanager
    def _connect(self, *, register: bool = True):
        """Yield a pooled connection after schema setup, else a direct one.

        Every chat turn used to open several fresh Neon connections (TLS +
        PgBouncer handshake each time). Reusing a small pool removes that cost
        while keeping the direct path for the one-time schema/extension setup.
        """
        pool = self._ensure_pool() if register and self._schema_ready else None
        if pool is not None:
            with pool.connection(timeout=15) as conn:
                yield conn
            return

        import psycopg

        # Neon's pooled endpoint runs PgBouncer in transaction mode, which is
        # incompatible with psycopg's server-side prepared statements.
        conn = psycopg.connect(
            self._url, prepare_threshold=None, connect_timeout=15
        )
        try:
            if register:
                from pgvector.psycopg import register_vector

                register_vector(conn)
            with conn:
                yield conn
        finally:
            conn.close()

    def ensure_schema(self) -> None:
        if self._schema_ready:
            return
        with self._lock:
            if self._schema_ready:
                return
            # The extension must exist before pgvector's adapter can register.
            with self._connect(register=False) as conn:
                _ensure_pg_schema(conn, self._embedding_dim)
            self._schema_ready = True

    # -- status --------------------------------------------------------------

    def write_status(
        self,
        document_id: str,
        *,
        file_name: str,
        status: str,
        source_kind: str = "pdf",
        mime_type: str = "application/pdf",
        chunks_indexed: int | None = None,
        error: str | None = None,
        summary: str | None = None,
        key_points: list[str] | None = None,
        action_items: list[str] | None = None,
        quiz: list[dict[str, str]] | None = None,
        ocr_used: bool = False,
        ocr_provider: str | None = None,
        insights_status: str = "pending",
        index_attempts: int | None = None,
    ) -> None:
        self.ensure_schema()
        row = _status_row(
            document_id,
            file_name=file_name,
            status=status,
            source_kind=source_kind,
            mime_type=mime_type,
            chunks_indexed=chunks_indexed,
            error=error,
            summary=summary,
            key_points=key_points,
            action_items=action_items,
            quiz=quiz,
            ocr_used=ocr_used,
            ocr_provider=ocr_provider,
            insights_status=insights_status,
            index_attempts=index_attempts,
        )
        from psycopg.rows import dict_row

        with self._connect() as conn, conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                insert into document_index (
                    document_id, file_name, source_kind, mime_type, status,
                    chunks_indexed, error, summary, key_points, action_items, quiz,
                    ocr_used, ocr_provider, insights_status, index_attempts, updated_at
                ) values (
                    %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s::jsonb, %s::jsonb,
                    %s, %s, %s, coalesce(%s, 0), now()
                )
                on conflict (document_id) do update set
                    file_name = excluded.file_name,
                    source_kind = excluded.source_kind,
                    mime_type = excluded.mime_type,
                    status = excluded.status,
                    chunks_indexed = excluded.chunks_indexed,
                    error = excluded.error,
                    summary = excluded.summary,
                    key_points = excluded.key_points,
                    action_items = excluded.action_items,
                    quiz = excluded.quiz,
                    ocr_used = excluded.ocr_used,
                    ocr_provider = excluded.ocr_provider,
                    insights_status = excluded.insights_status,
                    index_attempts = coalesce(excluded.index_attempts, document_index.index_attempts),
                    updated_at = now()
                returning document_id, file_name, source_kind, mime_type, status,
                          chunks_indexed, error, summary, key_points, action_items,
                          quiz, ocr_used, ocr_provider, insights_status,
                          index_attempts, updated_at
                """,
                (
                    document_id,
                    row["file_name"],
                    row["source_kind"],
                    row["mime_type"],
                    row["status"],
                    row["chunks_indexed"],
                    row["error"],
                    row["summary"],
                    json.dumps(row["key_points"]),
                    json.dumps(row["action_items"]),
                    json.dumps(row["quiz"]),
                    row["ocr_used"],
                    row["ocr_provider"],
                    row["insights_status"],
                    index_attempts,
                ),
            )
            stored = cur.fetchone()
        if stored:
            self._cache_status(document_id, dict(stored))
        else:
            self._invalidate_status(document_id)

    def read_status(self, document_id: str) -> dict[str, Any] | None:
        now = time.monotonic()
        with self._status_cache_lock:
            cached = self._status_cache.get(document_id)
            if cached and cached[0] > now:
                return dict(cached[1])

        self.ensure_schema()
        from psycopg.rows import dict_row

        with self._connect() as conn, conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                select document_id, file_name, source_kind, mime_type, status,
                       chunks_indexed, error, summary, key_points, action_items,
                       quiz, ocr_used, ocr_provider, insights_status, index_attempts, updated_at
                from document_index where document_id = %s
                """,
                (document_id,),
            )
            row = cur.fetchone()
        if not row:
            return None
        record = dict(row)
        self._cache_status(document_id, record)
        return dict(record)

    def list_stalled(self, stale_before: datetime) -> list[dict[str, Any]]:
        self.ensure_schema()
        from psycopg.rows import dict_row

        with self._connect() as conn, conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                select document_id, file_name, source_kind, mime_type, status,
                       chunks_indexed, error, summary, key_points, action_items,
                       quiz, ocr_used, ocr_provider, insights_status, index_attempts, updated_at
                from document_index
                where status in ('queued', 'indexing') and updated_at < %s
                order by updated_at asc
                """,
                (stale_before,),
            )
            rows = cur.fetchall()
            return [dict(row) for row in rows]

    @contextmanager
    def advisory_lock(self, lock_id: int):
        acquired = False
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute("select pg_try_advisory_lock(%s)", (lock_id,))
                row = cur.fetchone()
                acquired = bool(row and row[0])
            if not acquired:
                yield False
                return
            try:
                yield True
            finally:
                try:
                    with conn.cursor() as cur:
                        cur.execute("select pg_advisory_unlock(%s)", (lock_id,))
                except Exception:
                    pass

    def ping(self) -> None:
        """Readiness probe: fail unless the database answers a trivial query."""
        self.ensure_schema()
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("select 1")

    def pool_stats(self) -> dict[str, Any]:
        """Return connection pool metrics for health/soak diagnostics."""
        if self._pool is None:
            return {"mode": "direct" if self._schema_ready else "uninitialized"}
        try:
            stats = dict(self._pool.get_stats())
        except Exception:
            stats = {}
        return {"mode": "pool", **stats}

    # -- chunks --------------------------------------------------------------

    def replace_chunks(
        self,
        document_id: str,
        chunks: list[Document],
        embeddings: list[list[float]],
    ) -> None:
        if len(chunks) != len(embeddings):
            raise ValueError(
                f"got {len(embeddings)} embeddings for {len(chunks)} chunks"
            )
        for embedding in embeddings:
            if len(embedding) != self._embedding_dim:
                raise ValueError(
                    f"embedding dimension {len(embedding)} does not match "
                    f"RAG_EMBEDDING_DIM={self._embedding_dim}"
                )

        from pgvector import Vector

        self.ensure_schema()
        rows = [
            (
                document_id,
                chunk.metadata.get("chunk_index", index),
                chunk.metadata.get("page_number"),
                chunk.metadata.get("start_index"),
                chunk.metadata.get("source_label", "document"),
                chunk.page_content,
                Vector(embedding),
            )
            for index, (chunk, embedding) in enumerate(
                zip(chunks, embeddings, strict=True)
            )
        ]
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                "delete from document_chunk where document_id = %s", (document_id,)
            )
            cur.executemany(
                """
                insert into document_chunk (
                    document_id, chunk_index, page_number, start_index,
                    source_label, content, embedding
                ) values (%s, %s, %s, %s, %s, %s, %s)
                """,
                rows,
            )

    def similarity_search(
        self, document_id: str, query_embedding: list[float], k: int
    ) -> list[Document]:
        from pgvector import Vector

        self.ensure_schema()
        from psycopg.rows import dict_row

        with self._connect() as conn, conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                select chunk_index, page_number, start_index, source_label, content
                from document_chunk
                where document_id = %s
                order by embedding <=> %s
                limit %s
                """,
                (document_id, Vector(query_embedding), k),
            )
            rows = cur.fetchall()
        return [
            Document(
                page_content=row["content"],
                metadata={
                    "document_id": document_id,
                    "chunk_index": row["chunk_index"],
                    "page_number": row["page_number"],
                    "start_index": row["start_index"],
                    "source_label": row["source_label"],
                },
            )
            for row in rows
        ]

    def count_chunks(self, document_id: str) -> int:
        self.ensure_schema()
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                "select count(*) from document_chunk where document_id = %s",
                (document_id,),
            )
            return int(cur.fetchone()[0])

    def list_chunks(self, document_id: str) -> list[dict[str, Any]]:
        self.ensure_schema()
        from psycopg.rows import dict_row

        with self._connect() as conn, conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                select chunk_index, page_number, start_index, source_label
                from document_chunk
                where document_id = %s
                order by chunk_index
                """,
                (document_id,),
            )
            rows = cur.fetchall()
        return [dict(row) for row in rows]

    def delete_document(self, document_id: str) -> None:
        self.ensure_schema()
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                "delete from document_chunk where document_id = %s", (document_id,)
            )
            cur.execute(
                "delete from document_index where document_id = %s", (document_id,)
            )
        self._invalidate_status(document_id)


class MemoryStore:
    """In-process store for offline tests (same interface, cosine similarity)."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self.statuses: dict[str, dict[str, Any]] = {}
        self.chunks: dict[str, list[tuple[Document, list[float]]]] = defaultdict(list)

    def write_status(self, document_id: str, **kwargs: Any) -> None:
        with self._lock:
            existing = self.statuses.get(document_id, {})
            if kwargs.get("index_attempts") is None and "index_attempts" in existing:
                kwargs["index_attempts"] = existing["index_attempts"]
            self.statuses[document_id] = _status_row(document_id, **kwargs)

    def read_status(self, document_id: str) -> dict[str, Any] | None:
        with self._lock:
            status = self.statuses.get(document_id)
            return dict(status) if status else None

    def list_stalled(self, stale_before: datetime) -> list[dict[str, Any]]:
        with self._lock:
            results = []
            for s in self.statuses.values():
                if s.get("status") in {"queued", "indexing"}:
                    updated_at = s.get("updated_at")
                    if updated_at and ensure_utc(updated_at) < stale_before:
                        results.append(dict(s))
            return results

    def set_updated_at(self, document_id: str, updated_at: datetime) -> None:
        with self._lock:
            if document_id in self.statuses:
                self.statuses[document_id]["updated_at"] = updated_at

    @contextmanager
    def advisory_lock(self, lock_id: int):
        yield True

    def replace_chunks(
        self,
        document_id: str,
        chunks: list[Document],
        embeddings: list[list[float]],
    ) -> None:
        if len(chunks) != len(embeddings):
            raise ValueError(
                f"got {len(embeddings)} embeddings for {len(chunks)} chunks"
            )
        with self._lock:
            self.chunks[document_id] = list(zip(chunks, embeddings, strict=True))

    def similarity_search(
        self, document_id: str, query_embedding: list[float], k: int
    ) -> list[Document]:
        with self._lock:
            entries = list(self.chunks.get(document_id, []))
        ranked = sorted(
            entries,
            key=lambda item: cosine_similarity(item[1], query_embedding),
            reverse=True,
        )
        return [doc for doc, _ in ranked[:k]]

    def count_chunks(self, document_id: str) -> int:
        with self._lock:
            return len(self.chunks.get(document_id, []))

    def list_chunks(self, document_id: str) -> list[dict[str, Any]]:
        with self._lock:
            entries = sorted(
                self.chunks.get(document_id, []),
                key=lambda item: item[0].metadata.get("chunk_index", 0),
            )
        return [
            {
                "chunk_index": doc.metadata.get("chunk_index", index),
                "page_number": doc.metadata.get("page_number"),
                "start_index": doc.metadata.get("start_index"),
                "source_label": doc.metadata.get("source_label", "document"),
            }
            for index, (doc, _) in enumerate(entries)
        ]

    def ping(self) -> None:
        return None

    def pool_stats(self) -> dict[str, Any]:
        with self._lock:
            return {"mode": "memory", "documents": len(self.statuses)}

    def delete_document(self, document_id: str) -> None:
        with self._lock:
            self.statuses.pop(document_id, None)
            self.chunks.pop(document_id, None)


_store: Store | None = None
_store_lock = threading.Lock()


def get_store() -> Store:
    global _store
    if _store is None:
        with _store_lock:
            if _store is None:
                if settings.store_backend == "memory":
                    _store = MemoryStore()
                else:
                    if not settings.database_url:
                        raise RuntimeError(
                            "DATABASE_URL is required for the pgvector store "
                            "(set BOOKIFY_STORE=memory for an in-process store)."
                        )
                    _store = PostgresStore(
                        settings.database_url, settings.embedding_dim
                    )
    return _store


def set_store(store: Store | None) -> None:
    """Swap the process-wide store (tests). ``None`` resets the default."""
    global _store
    with _store_lock:
        _store = store
