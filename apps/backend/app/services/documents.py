from __future__ import annotations

import asyncio
import logging
import shutil
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import urlparse
from uuid import uuid4

from app import dependencies as deps
from app.config import settings
from app.observability import (
    add_breadcrumb,
    capture_exception,
    capture_message,
    set_document_context,
)
from app.schemas import DocumentStatusResponse
from app.services import (
    chunking,
    formatting,
    insights,
    loaders,
    ocr,
    upstream,
    url_import,
)
from app.services.errors import (
    ConflictError,
    NotFoundError,
    PayloadTooLargeError,
    ValidationError,
)
from app.services.object_storage import ObjectStream, get_object_storage
from app.services.primitives import embed_batched, ensure_utc
from app.services.store import Store, get_store

logger = logging.getLogger(__name__)

# document_id -> monotonic timestamp. Guards the tiny window between scheduling
# an indexing task and its first status write, plus mid-index deletes.
_deleted_documents: dict[str, float] = {}
_deleted_documents_lock = threading.Lock()
_TOMBSTONE_TTL_SECONDS = 24 * 60 * 60

# Track active indexing tasks in this process so the watchdog does not
# attempt to recover documents that are actively being indexed.
_active_indexing: set[str] = set()
_active_indexing_lock = threading.Lock()

# File metadata (display name + media type) is written once when a document is
# uploaded and never changes. Remembering it in-process lets the file endpoint
# stream bytes straight off local disk without paying a Neon round-trip on
# every PDF Range request. Entries are scoped to the current store instance so
# tests that swap in a fresh MemoryStore never see stale metadata.
_file_metadata_store: Store | None = None
_file_metadata_cache: dict[str, tuple[str, str]] = {}
_file_metadata_lock = threading.Lock()


def _remember_file_metadata(
    store: Store, document_id: str, file_name: str, mime_type: str
) -> None:
    global _file_metadata_store
    with _file_metadata_lock:
        if _file_metadata_store is not store:
            _file_metadata_cache.clear()
            _file_metadata_store = store
        _file_metadata_cache[document_id] = (file_name, mime_type)


def _cached_file_metadata(
    store: Store, document_id: str
) -> tuple[str, str] | None:
    with _file_metadata_lock:
        if _file_metadata_store is not store:
            return None
        return _file_metadata_cache.get(document_id)


def _forget_file_metadata(store: Store, document_id: str) -> None:
    with _file_metadata_lock:
        if _file_metadata_store is store:
            _file_metadata_cache.pop(document_id, None)


def _clear_file_metadata_cache() -> None:
    global _file_metadata_store
    with _file_metadata_lock:
        _file_metadata_cache.clear()
        _file_metadata_store = None


@dataclass(frozen=True)
class QueuedDocument:
    document_id: str
    file_name: str
    upload_path: Path | str
    source_kind: str
    mime_type: str
    source_url: str | None = None

    def to_response(self) -> dict[str, str]:
        payload: dict[str, str] = {
            "document_id": self.document_id,
            "file_name": self.file_name,
            "status": "queued",
            "source_kind": self.source_kind,
            "mime_type": self.mime_type,
        }
        if self.source_url is not None:
            payload["source_url"] = self.source_url
        return payload


def is_indexing_active(document_id: str) -> bool:
    with _active_indexing_lock:
        return document_id in _active_indexing


@contextmanager
def track_indexing(document_id: str):
    with _active_indexing_lock:
        _active_indexing.add(document_id)
    try:
        yield
    finally:
        with _active_indexing_lock:
            _active_indexing.discard(document_id)


def write_document_status(
    document_id: str,
    *,
    file_name: str,
    status: str,
    source_kind: str = loaders.PDF,
    mime_type: str | None = None,
    chunks_indexed: int | None = None,
    error: str | None = None,
    summary: str | None = None,
    key_points: list[Any] | None = None,
    action_items: list[Any] | None = None,
    quiz: list[dict[str, Any]] | None = None,
    suggested_questions: list[str] | None = None,
    insights_coverage: float | None = None,
    ocr_used: bool = False,
    ocr_provider: str | None = None,
    insights_status: str = "pending",
    index_attempts: int | None = None,
    store: Store | None = None,
) -> None:
    active_store = store or get_store()
    resolved_mime_type = mime_type or loaders.mime_type_for(source_kind)
    active_store.write_status(
        document_id,
        file_name=file_name,
        status=status,
        source_kind=source_kind,
        mime_type=resolved_mime_type,
        chunks_indexed=chunks_indexed,
        error=error,
        summary=summary,
        key_points=key_points,
        action_items=action_items,
        quiz=quiz,
        suggested_questions=suggested_questions,
        insights_coverage=insights_coverage,
        ocr_used=ocr_used,
        ocr_provider=ocr_provider,
        insights_status=insights_status,
        index_attempts=index_attempts,
    )
    _remember_file_metadata(active_store, document_id, file_name, resolved_mime_type)


def find_uploaded_key(document_id: str) -> str | None:
    return get_object_storage().find_key(document_id)


def find_uploaded_file(document_id: str) -> Path | None:
    storage = get_object_storage()
    if not storage.is_local:
        return None
    key = storage.find_key(document_id)
    if key is None:
        return None
    return settings.uploads_dir / key


def _resolve_upload_ref(document_id: str) -> Path | str | None:
    storage = get_object_storage()
    key = storage.find_key(document_id)
    if key is None:
        return None
    return settings.uploads_dir / key if storage.is_local else key


@contextmanager
def _materialize_upload(upload_ref: Path | str) -> Iterator[Path]:
    if isinstance(upload_ref, Path):
        yield upload_ref
    else:
        with get_object_storage().materialize(upload_ref) as local_path:
            yield local_path


def _resolve_file_metadata(store: Store, document_id: str) -> tuple[str, str]:
    cached = _cached_file_metadata(store, document_id)
    if cached is None:
        # Cache miss after a process restart: confirm the status row still
        # exists and take the authoritative name/media type from it. Normal
        # uploads populate the cache in write_document_status, so the hot path
        # never reaches this branch.
        status = read_document_status(document_id, store=store)
        media_type = status.mime_type or loaders.mime_type_for(status.source_kind)
        file_name = status.file_name
        _remember_file_metadata(store, document_id, file_name, media_type)
        return file_name, media_type
    return cached


def read_document_status(
    document_id: str, *, store: Store | None = None
) -> DocumentStatusResponse:
    record = (store or get_store()).read_status(document_id)
    if record is None:
        raise NotFoundError("Document not found.")

    updated_at = record.get("updated_at")
    stalled = False
    if record.get("status") in {"queued", "indexing"} and updated_at:
        age = (datetime.now(UTC) - ensure_utc(updated_at)).total_seconds()
        stalled = age > settings.index_stale_seconds

    return DocumentStatusResponse.model_validate({**record, "stalled": stalled})


def ensure_document_exists(
    document_id: str, *, store: Store | None = None
) -> None:
    active_store = store or get_store()
    status = read_document_status(document_id, store=active_store)
    if status.status == "failed":
        raise ValidationError(status.error or "Document indexing failed.")
    if status.status != "ready":
        raise ConflictError("Document is still being indexed.")
    if status.chunks_indexed is not None and status.chunks_indexed > 0:
        return
    if active_store.count_chunks(document_id) == 0:
        raise NotFoundError("Document index not found.")


def get_document_file(
    document_id: str, *, store: Store | None = None
) -> tuple[Path, str, str]:
    active_store = store or get_store()
    storage = get_object_storage()
    if not storage.is_local:
        raise NotFoundError("Document file is stored in object storage.")
    key = storage.find_key(document_id)
    if key is None:
        raise NotFoundError("Document file not found.")

    file_name, media_type = _resolve_file_metadata(active_store, document_id)
    return settings.uploads_dir / key, media_type, file_name


def get_document_file_stream(
    document_id: str,
    *,
    range_header: str | None = None,
    if_range_header: str | None = None,
    store: Store | None = None,
) -> tuple[ObjectStream, str, str]:
    active_store = store or get_store()
    storage = get_object_storage()
    key = storage.find_key(document_id)
    if key is None:
        raise NotFoundError("Document file not found.")

    # Verify status row / metadata before streaming so orphan objects return 404.
    file_name, media_type = _resolve_file_metadata(active_store, document_id)
    stream = storage.open_stream(
        key,
        range_header=range_header,
        if_range_header=if_range_header,
    )
    if stream is None:
        raise NotFoundError("Document file not found.")
    return stream, media_type, file_name


def get_document_text(
    document_id: str, *, store: Store | None = None
) -> tuple[str, str]:
    """Return normalized UTF-8 preview text for DOCX, TXT, MD, and URL docs."""
    status = read_document_status(document_id, store=store)
    storage = get_object_storage()
    upload_key = storage.find_key(document_id)
    if upload_key is None:
        raise NotFoundError("Document file not found.")

    kind = loaders.normalize_source_kind(status.source_kind)
    if loaders.loader_kind(kind) == loaders.PDF:
        raise ValidationError(
            "Text preview is only available for DOCX, text, Markdown, and URL documents."
        )

    try:
        with storage.materialize(upload_key) as upload_path:
            docs, _ = loaders.load_document(upload_path, kind)
    except ValueError as exc:
        raise ValidationError(str(exc)) from exc

    text = "\n\n".join(doc.page_content for doc in docs if doc.page_content)
    if not text.strip():
        raise ValidationError("The document did not contain readable text.")
    return text, status.file_name


def get_document_chunks(
    document_id: str, *, store: Store | None = None
) -> list[dict]:
    active_store = store or get_store()
    read_document_status(document_id, store=active_store)
    return active_store.list_chunks(document_id)


def enqueue_upload(
    file_name: str | None,
    content_type: str | None,
    file_bytes: bytes,
    *,
    store: Store | None = None,
) -> QueuedDocument:
    kind = loaders.detect_kind(file_name, content_type)
    if kind is None:
        raise ValidationError(
            "Unsupported file type. Upload a PDF, DOCX, TXT, or Markdown file."
        )
    if not file_bytes:
        raise ValidationError("Uploaded file is empty.")
    if len(file_bytes) > settings.max_upload_bytes:
        raise PayloadTooLargeError(
            f"{loaders.label_for(kind)} exceeds the {settings.max_upload_mb}MB limit."
        )
    try:
        loaders.validate_bytes(kind, file_bytes)
    except ValueError as exc:
        raise ValidationError(str(exc)) from exc

    document_id = str(uuid4())
    safe_name = loaders.sanitize_file_name(file_name, kind)
    mime_type = loaders.mime_type_for(kind)
    return _persist_upload_and_queue(
        document_id=document_id,
        safe_name=safe_name,
        kind=kind,
        mime_type=mime_type,
        write_object=lambda storage: storage.put_bytes(
            document_id, safe_name, file_bytes, content_type=mime_type
        ),
        breadcrumb_message="Upload queued for indexing",
        log_message="queued upload %s (%s)",
        log_args=(document_id, kind),
        store=store,
    )


def _persist_upload_and_queue(
    *,
    document_id: str,
    safe_name: str,
    kind: str,
    mime_type: str,
    write_object,
    breadcrumb_message: str,
    log_message: str,
    log_args: tuple,
    source_url: str | None = None,
    store: Store | None = None,
) -> QueuedDocument:
    """Write the uploaded artifact and initial status row, cleaning up on failure."""
    storage = get_object_storage()
    stored_key: str | None = None
    try:
        stored_key = write_object(storage)
        write_document_status(
            document_id,
            file_name=safe_name,
            status="queued",
            source_kind=kind,
            mime_type=mime_type,
            store=store,
        )
    except Exception:
        if stored_key is not None:
            try:
                storage.delete_key(stored_key)
            except Exception:
                logger.warning(
                    "failed to clean up uploaded object %s after enqueue error",
                    stored_key,
                    exc_info=True,
                )
        else:
            try:
                storage.delete_document(document_id)
            except Exception:
                logger.warning(
                    "failed to clean up partial upload for %s after enqueue error",
                    document_id,
                    exc_info=True,
                )
        raise

    upload_path: Path | str = (
        settings.uploads_dir / stored_key if storage.is_local else stored_key
    )
    add_breadcrumb(
        "document",
        breadcrumb_message,
        data={"document_id": document_id, "source_kind": kind},
    )
    logger.info(
        log_message,
        *log_args,
        extra={
            "event": "document_queued",
            "document_id": document_id,
            "source_kind": kind,
        },
    )
    return QueuedDocument(
        document_id=document_id,
        file_name=safe_name,
        upload_path=upload_path,
        source_kind=kind,
        mime_type=mime_type,
        source_url=source_url,
    )


def enqueue_url_import(
    url: str, *, store: Store | None = None
) -> QueuedDocument:
    result = url_import.import_url(url)
    document_id = str(uuid4())
    base_name = result.title or urlparse(result.final_url).netloc or "imported-page"
    safe_name = loaders.sanitize_file_name(f"{base_name}.txt", loaders.TXT)
    mime_type = loaders.mime_type_for(loaders.URL)
    return _persist_upload_and_queue(
        document_id=document_id,
        safe_name=safe_name,
        kind=loaders.URL,
        mime_type=mime_type,
        write_object=lambda storage: storage.put_text(
            document_id, safe_name, result.text, content_type=mime_type
        ),
        breadcrumb_message="URL import queued for indexing",
        log_message="queued URL import %s",
        log_args=(document_id,),
        source_url=result.final_url,
        store=store,
    )


def queue_retry(
    document_id: str, *, store: Store | None = None
) -> QueuedDocument:
    active_store = store or get_store()
    status = read_document_status(document_id, store=active_store)
    if status.status == "ready":
        raise ConflictError("Document is already indexed.")
    if status.status in {"queued", "indexing"} and not status.stalled:
        raise ConflictError("Indexing is already in progress.")

    upload_ref = _resolve_upload_ref(document_id)
    if upload_ref is None:
        raise NotFoundError("Document file not found.")

    write_document_status(
        document_id,
        file_name=status.file_name,
        status="queued",
        source_kind=status.source_kind,
        mime_type=status.mime_type,
        index_attempts=(status.index_attempts or 0) + 1,
        store=active_store,
    )
    return QueuedDocument(
        document_id=document_id,
        file_name=status.file_name,
        upload_path=upload_ref,
        source_kind=status.source_kind,
        mime_type=status.mime_type,
    )


def queue_insights_regeneration(
    document_id: str, *, store: Store | None = None
) -> DocumentStatusResponse:
    """Mark a ready document's insights as pending before regenerating."""
    active_store = store or get_store()
    ensure_document_exists(document_id, store=active_store)
    status = read_document_status(document_id, store=active_store)
    write_document_status(
        document_id,
        file_name=status.file_name,
        status="ready",
        source_kind=status.source_kind,
        mime_type=status.mime_type,
        chunks_indexed=status.chunks_indexed,
        ocr_used=status.ocr_used,
        ocr_provider=status.ocr_provider,
        insights_status="pending",
        index_attempts=status.index_attempts,
        store=active_store,
    )
    return read_document_status(document_id, store=active_store)


def regenerate_insights(
    document_id: str, *, store: Store | None = None
) -> dict[str, Any]:
    """Re-run insights from stored chunks without re-uploading or re-embedding."""
    active_store = store or get_store()
    if _document_was_deleted(document_id, store=active_store):
        return dict(insights.EMPTY_INSIGHTS)

    status = read_document_status(document_id, store=active_store)
    chunks = active_store.list_chunk_documents(document_id)
    if not chunks:
        document_insights = dict(insights.EMPTY_INSIGHTS)
    else:
        try:
            document_insights = insights.generate_insights(chunks)
        except Exception as exc:
            capture_exception(exc)
            document_insights = dict(insights.EMPTY_INSIGHTS)

    has_insights = any(
        document_insights.get(key)
        for key in ("summary", "key_points", "action_items", "quiz")
    )
    if _document_was_deleted(document_id, store=active_store):
        active_store.delete_document(document_id)
        return document_insights

    try:
        write_document_status(
            document_id,
            file_name=status.file_name,
            status="ready",
            source_kind=status.source_kind,
            mime_type=status.mime_type,
            chunks_indexed=status.chunks_indexed,
            ocr_used=status.ocr_used,
            ocr_provider=status.ocr_provider,
            insights_status="ready" if has_insights else "unavailable",
            index_attempts=status.index_attempts,
            store=active_store,
            **document_insights,
        )
    except Exception as exc:
        capture_exception(exc)
    return document_insights


def delete_document_storage(document_id: str) -> None:
    """Best-effort cleanup of uploaded objects and legacy local artifacts.

    Safe to run in a FastAPI BackgroundTask after DB rows are already deleted
    and the tombstone is recorded. Retries once on transient storage errors so
    an intermittent S3 blip does not silently orphan objects.
    """
    storage = get_object_storage()
    if storage.is_local:
        shutil.rmtree(settings.vectorstores_dir / document_id, ignore_errors=True)
        legacy_status = settings.vectorstores_dir / f"{document_id}.json"
        if legacy_status.exists():
            legacy_status.unlink()

    last_error: Exception | None = None
    for attempt in range(2):
        try:
            storage.delete_document(document_id)
            return
        except Exception as exc:
            last_error = exc
            if attempt == 0:
                time.sleep(0.25)

    if last_error is not None:
        capture_exception(last_error)
        logger.warning(
            "failed to delete stored object(s) for document %s after retry: %s",
            document_id,
            last_error,
            extra={"event": "storage_delete_failed", "document_id": document_id},
        )


def delete_document_files(
    document_id: str, *, store: Store | None = None
) -> None:
    _remember_deleted(document_id)
    active_store = store or get_store()
    active_store.delete_document(document_id)
    _forget_file_metadata(active_store, document_id)
    storage = get_object_storage()
    if storage.is_local:
        shutil.rmtree(settings.vectorstores_dir / document_id, ignore_errors=True)
        legacy_status = settings.vectorstores_dir / f"{document_id}.json"
        if legacy_status.exists():
            legacy_status.unlink()
    storage.delete_document(document_id)


def delete_document(
    document_id: str,
    *,
    store: Store | None = None,
    cleanup_storage: bool = True,
) -> None:
    active_store = store or get_store()
    existed = active_store.delete_document(document_id)
    if not existed:
        raise NotFoundError("Document not found.")
    _remember_deleted(document_id)
    _forget_file_metadata(active_store, document_id)
    if cleanup_storage:
        delete_document_storage(document_id)


def _remember_deleted(document_id: str) -> None:
    """Remember a deletion so an in-flight indexing task cannot resurrect it."""
    now = time.monotonic()
    with _deleted_documents_lock:
        _deleted_documents[document_id] = now
        cutoff = now - _TOMBSTONE_TTL_SECONDS
        for key, seen in list(_deleted_documents.items()):
            if seen < cutoff:
                del _deleted_documents[key]


def _recently_deleted(document_id: str) -> bool:
    with _deleted_documents_lock:
        return document_id in _deleted_documents


def _document_was_deleted(
    document_id: str, *, store: Store | None = None
) -> bool:
    """True when the status row vanished while indexing was running."""
    if _recently_deleted(document_id):
        return True
    try:
        return (store or get_store()).read_status(document_id) is None
    except Exception:
        # Never let bookkeeping hide a real indexing error.
        return False


def index_document(
    document_id: str,
    file_name: str,
    upload_path: Path | str,
    source_kind: str = loaders.PDF,
    mime_type: str | None = None,
    *,
    store: Store | None = None,
    embedding_model: Any | None = None,
) -> None:
    """Index one uploaded document, whatever its format."""
    if _recently_deleted(document_id):
        return

    with track_indexing(document_id):
        _index_document(
            document_id,
            file_name,
            upload_path,
            source_kind,
            mime_type,
            store=store,
            embedding_model=embedding_model,
        )


def _index_document(
    document_id: str,
    file_name: str,
    upload_path: Path | str,
    source_kind: str = loaders.PDF,
    mime_type: str | None = None,
    *,
    store: Store | None = None,
    embedding_model: Any | None = None,
) -> None:
    active_store = store or get_store()
    kind = loaders.normalize_source_kind(source_kind)
    mime = mime_type or loaders.mime_type_for(kind)
    started = time.perf_counter()
    set_document_context(document_id, file_name=file_name, source_kind=kind)
    add_breadcrumb(
        "indexing",
        "Indexing started",
        data={"document_id": document_id, "source_kind": kind},
    )
    write_document_status(
        document_id,
        file_name=file_name,
        status="indexing",
        source_kind=kind,
        mime_type=mime,
        store=active_store,
    )

    load_seconds = ocr_seconds = chunk_seconds = 0.0
    embed_seconds = store_seconds = 0.0
    chunks: list = []
    ocr_used = False
    ocr_provider: str | None = None
    is_pdf = loaders.loader_kind(kind) == loaders.PDF
    stage = "loading"

    try:
        with _materialize_upload(upload_path) as local_path:
            step = time.perf_counter()
            docs, page_count = loaders.load_document(local_path, kind)
            load_seconds = time.perf_counter() - step

            if (
                is_pdf
                and settings.ocr_provider != "off"
                and ocr.needs_ocr(docs, page_count)
            ):
                step = time.perf_counter()
                add_breadcrumb(
                    "ocr",
                    "OCR triggered",
                    data={"document_id": document_id, "page_count": page_count},
                )
                result = ocr.ocr_pdf(local_path, file_name)
                ocr_seconds = time.perf_counter() - step
                if result.chars > sum(len(doc.page_content.strip()) for doc in docs):
                    docs = result.documents
                    ocr_used = True
                    ocr_provider = result.provider

        if not docs:
            if is_pdf:
                raise ValueError("The PDF did not contain readable pages.")
            raise ValueError("The document did not contain readable text.")

        step = time.perf_counter()
        chunks = chunking.split_documents(docs, embedding_model=embedding_model)
        chunk_seconds = time.perf_counter() - step

        if not chunks:
            if is_pdf:
                raise ValueError(
                    "The PDF did not contain enough readable text to index."
                )
            raise ValueError(
                "The document did not contain enough readable text to index."
            )

        for chunk_index, chunk in enumerate(chunks):
            page_number = formatting.normalize_page_number(chunk.metadata)
            chunk.metadata.update(
                {
                    "document_id": document_id,
                    "file_name": file_name,
                    "chunk_index": chunk_index,
                    "page_number": page_number,
                    "source_label": formatting.source_label(
                        {**chunk.metadata, "chunk_index": chunk_index}
                    ),
                }
            )

        stage = "embedding"
        step = time.perf_counter()
        embeddings = embed_batched(
            [chunk.page_content for chunk in chunks],
            embedding_model or deps.get_embedding_model(),
            settings.embedding_batch_size,
            max_retries=settings.embedding_max_retries,
            retry_base_delay=settings.embedding_retry_base_seconds,
        )
        embed_seconds = time.perf_counter() - step

        stage = "storing"
        step = time.perf_counter()
        active_store.replace_chunks(document_id, chunks, embeddings)
        store_seconds = time.perf_counter() - step

        # Chunks are searchable as soon as they are stored. Insights are a
        # second LLM call and must not hold chat (or the preview) hostage, so
        # mark the document ready now and patch the insights in afterwards.
        if _document_was_deleted(document_id, store=active_store):
            active_store.delete_document(document_id)
            return
        write_document_status(
            document_id,
            file_name=file_name,
            status="ready",
            source_kind=kind,
            mime_type=mime,
            chunks_indexed=len(chunks),
            ocr_used=ocr_used,
            ocr_provider=ocr_provider,
            store=active_store,
        )
    except Exception as exc:
        root_exc = upstream.unwrap_exception(exc)
        translated = (
            upstream.translate_upstream_error(
                exc,
                service=(
                    "Mistral's embedding service"
                    if stage == "embedding"
                    else "Mistral's service"
                ),
            )
            if stage in {"embedding", "ocr"}
            else None
        )
        user_error = str(translated) if translated else str(root_exc)
        capture_exception(root_exc)
        if _document_was_deleted(document_id, store=active_store):
            active_store.delete_document(document_id)
            return
        write_document_status(
            document_id,
            file_name=file_name,
            status="failed",
            source_kind=kind,
            mime_type=mime,
            error=user_error,
            insights_status="unavailable",
            store=active_store,
        )
        duration_ms = round((time.perf_counter() - started) * 1000, 2)
        add_breadcrumb(
            "indexing",
            "Indexing failed",
            level="error",
            data={"document_id": document_id, "error": user_error, "stage": stage},
        )
        logger.error(
            "index %s failed in %.2fs during %s after load=%.2fs ocr=%.2fs chunk=%.2fs "
            "embed=%.2fs store=%.2fs: %s",
            document_id,
            time.perf_counter() - started,
            stage,
            load_seconds,
            ocr_seconds,
            chunk_seconds,
            embed_seconds,
            store_seconds,
            root_exc,
            extra={
                "event": "document_failed",
                "document_id": document_id,
                "source_kind": kind,
                "duration_ms": duration_ms,
            },
        )
        return

    # Best-effort enrichment. A failure here (including the status patch) must
    # never turn a searchable document into a failed one.
    step = time.perf_counter()
    try:
        document_insights = insights.generate_insights(chunks)
    except Exception as exc:
        capture_exception(exc)
        document_insights = dict(insights.EMPTY_INSIGHTS)
    insights_seconds = time.perf_counter() - step

    has_insights = any(
        document_insights.get(key)
        for key in ("summary", "key_points", "action_items", "quiz")
    )
    if _document_was_deleted(document_id, store=active_store):
        active_store.delete_document(document_id)
        return
    try:
        write_document_status(
            document_id,
            file_name=file_name,
            status="ready",
            source_kind=kind,
            mime_type=mime,
            chunks_indexed=len(chunks),
            ocr_used=ocr_used,
            ocr_provider=ocr_provider,
            insights_status="ready" if has_insights else "unavailable",
            store=active_store,
            **document_insights,
        )
    except Exception as exc:
        capture_exception(exc)

    duration_ms = round((time.perf_counter() - started) * 1000, 2)
    add_breadcrumb(
        "indexing",
        "Indexing ready",
        data={
            "document_id": document_id,
            "chunks": len(chunks),
            "ocr_provider": ocr_provider or "no",
        },
    )
    logger.info(
        "index %s ready in %.2fs (load=%.2fs ocr=%.2fs chunk=%.2fs embed=%.2fs "
        "store=%.2fs insights=%.2fs, chunks=%d, ocr=%s)",
        document_id,
        time.perf_counter() - started,
        load_seconds,
        ocr_seconds,
        chunk_seconds,
        embed_seconds,
        store_seconds,
        insights_seconds,
        len(chunks),
        ocr_provider or "no",
        extra={
            "event": "document_ready",
            "document_id": document_id,
            "source_kind": kind,
            "duration_ms": duration_ms,
            "chunks": len(chunks),
            "ocr_provider": ocr_provider or "no",
        },
    )


def index_pdf(document_id: str, file_name: str, upload_path: Path) -> None:
    """Backwards-compatible PDF entry point used by scripts and old callers."""
    index_document(
        document_id,
        file_name,
        upload_path,
        loaders.PDF,
        loaders.mime_type_for(loaders.PDF),
    )


INDEX_WATCHDOG_LOCK_ID = 829471923


def recover_stalled_documents(*, store: Store | None = None) -> list[str]:
    """Find queued/indexing documents older than index_stale_seconds and retry them."""
    active_store = store or get_store()
    recovered: list[str] = []

    with active_store.advisory_lock(INDEX_WATCHDOG_LOCK_ID) as acquired:
        if not acquired:
            return recovered

        cutoff = datetime.now(UTC) - timedelta(seconds=settings.index_stale_seconds)
        stalled_list = active_store.list_stalled(cutoff)
        for item in stalled_list:
            doc_id = item["document_id"]
            if is_indexing_active(doc_id) or _recently_deleted(doc_id):
                continue

            attempts = int(item.get("index_attempts") or 0)
            file_name = item.get("file_name", "document")
            source_kind = item.get("source_kind", loaders.PDF)
            mime_type = item.get("mime_type", loaders.mime_type_for(source_kind))

            if attempts >= settings.index_max_attempts:
                logger.warning(
                    "stalled document %s exceeded max attempts (%d); marking failed",
                    doc_id,
                    settings.index_max_attempts,
                    extra={
                        "event": "document_max_attempts_exceeded",
                        "document_id": doc_id,
                        "attempt": attempts,
                        "max_attempts": settings.index_max_attempts,
                    },
                )
                add_breadcrumb(
                    "watchdog",
                    "Stalled document exceeded max retry attempts",
                    level="warning",
                    data={
                        "document_id": doc_id,
                        "attempts": attempts,
                        "max_attempts": settings.index_max_attempts,
                    },
                )
                capture_message(
                    f"Document {doc_id} stalled and exceeded max retry attempts "
                    f"({settings.index_max_attempts})",
                    level="error",
                    event="document_max_attempts_exceeded",
                    document_id=doc_id,
                )
                write_document_status(
                    doc_id,
                    file_name=file_name,
                    status="failed",
                    source_kind=source_kind,
                    mime_type=mime_type,
                    error=(
                        "Indexing stalled and exceeded maximum retry attempts "
                        f"({settings.index_max_attempts})."
                    ),
                    insights_status="unavailable",
                    index_attempts=attempts,
                    store=active_store,
                )
                continue

            upload_ref = _resolve_upload_ref(doc_id)
            if upload_ref is None:
                logger.warning(
                    "stalled document %s file not found in storage; marking failed",
                    doc_id,
                    extra={
                        "event": "document_stalled_file_missing",
                        "document_id": doc_id,
                        "attempt": attempts,
                    },
                )
                add_breadcrumb(
                    "watchdog",
                    "Stalled document file missing in storage",
                    level="warning",
                    data={"document_id": doc_id, "attempts": attempts},
                )
                capture_message(
                    f"Stalled document {doc_id} file missing in storage",
                    level="warning",
                    event="document_stalled_file_missing",
                    document_id=doc_id,
                )
                write_document_status(
                    doc_id,
                    file_name=file_name,
                    status="failed",
                    source_kind=source_kind,
                    mime_type=mime_type,
                    error="Uploaded document file could not be found for retry.",
                    insights_status="unavailable",
                    index_attempts=attempts,
                    store=active_store,
                )
                continue

            attempts += 1
            logger.info(
                "recovering stalled document %s (attempt %d/%d)",
                doc_id,
                attempts,
                settings.index_max_attempts,
                extra={
                    "event": "document_stalled",
                    "document_id": doc_id,
                    "attempt": attempts,
                    "max_attempts": settings.index_max_attempts,
                },
            )
            add_breadcrumb(
                "watchdog",
                "Stalled document auto-retried",
                data={
                    "document_id": doc_id,
                    "attempt": attempts,
                    "max_attempts": settings.index_max_attempts,
                },
            )
            write_document_status(
                doc_id,
                file_name=file_name,
                status="queued",
                source_kind=source_kind,
                mime_type=mime_type,
                index_attempts=attempts,
                store=active_store,
            )
            threading.Thread(
                target=index_document,
                args=(doc_id, file_name, upload_ref, source_kind, mime_type),
                daemon=True,
            ).start()
            recovered.append(doc_id)

    return recovered


async def watchdog_loop() -> None:
    logger.info(
        "starting indexing watchdog (interval=%ss, stale=%ss, max_attempts=%d)",
        settings.index_watchdog_interval_seconds,
        settings.index_stale_seconds,
        settings.index_max_attempts,
    )
    while True:
        try:
            await asyncio.sleep(settings.index_watchdog_interval_seconds)
            await asyncio.to_thread(recover_stalled_documents)
        except asyncio.CancelledError:
            break
        except Exception as exc:
            capture_exception(exc)
            logger.exception("indexing watchdog iteration failed: %s", exc)
