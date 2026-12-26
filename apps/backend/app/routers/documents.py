from __future__ import annotations

from typing import Literal

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    File,
    Query,
    Request,
    Response,
    UploadFile,
)
from fastapi.responses import FileResponse, StreamingResponse

from app.schemas import DocumentStatusResponse, UrlImportRequest
from app.security import require_backend_auth
from app.services import documents
from app.services.object_storage import get_object_storage

router = APIRouter(tags=["documents"])


def _schedule_indexing(
    background_tasks: BackgroundTasks, queued: documents.QueuedDocument
) -> None:
    background_tasks.add_task(
        documents.index_document,
        queued.document_id,
        queued.file_name,
        queued.upload_path,
        queued.source_kind,
        queued.mime_type,
    )


@router.get(
    "/documents/{document_id}/file", dependencies=[Depends(require_backend_auth)]
)
def get_document_file(
    document_id: str,
    request: Request,
    view: Literal["raw", "text"] = Query(default="raw"),
) -> Response:
    if view == "text":
        text, file_name = documents.get_document_text(document_id)
        return Response(
            content=text,
            media_type="text/plain; charset=utf-8",
            headers={
                "Content-Disposition": f'inline; filename="{file_name}"',
                "Cache-Control": "private, max-age=86400, immutable",
            },
        )

    storage = get_object_storage()
    if storage.is_local:
        upload_path, media_type, file_name = documents.get_document_file(document_id)
        return FileResponse(
            upload_path,
            media_type=media_type,
            headers={
                "Content-Disposition": f'inline; filename="{file_name}"',
                "Cache-Control": "private, max-age=86400, immutable",
            },
        )

    stream, media_type, file_name = documents.get_document_file_stream(
        document_id,
        range_header=request.headers.get("range"),
        if_range_header=request.headers.get("if-range"),
    )
    headers = dict(stream.headers)
    if stream.status_code != 416:
        headers["Content-Disposition"] = f'inline; filename="{file_name}"'
        headers["Cache-Control"] = "private, max-age=86400, immutable"
    return StreamingResponse(
        stream.chunks,
        status_code=stream.status_code,
        media_type=media_type if stream.status_code != 416 else None,
        headers=headers,
    )


@router.get(
    "/documents/{document_id}/chunks", dependencies=[Depends(require_backend_auth)]
)
def get_document_chunks(document_id: str) -> dict[str, list[dict]]:
    """Chunk positions so the text reader can jump to a citation."""
    return {"chunks": documents.get_document_chunks(document_id)}


@router.post(
    "/documents/{document_id}/retry", dependencies=[Depends(require_backend_auth)]
)
def retry_document(
    document_id: str, background_tasks: BackgroundTasks
) -> dict[str, str]:
    """Re-run indexing for a failed or orphaned document."""
    queued = documents.queue_retry(document_id)
    _schedule_indexing(background_tasks, queued)
    return {"document_id": document_id, "status": "queued"}


@router.post(
    "/documents/{document_id}/insights/regenerate",
    response_model=DocumentStatusResponse,
    dependencies=[Depends(require_backend_auth)],
)
def regenerate_document_insights(
    document_id: str, background_tasks: BackgroundTasks
) -> DocumentStatusResponse:
    """Regenerate whole-document insights from stored chunks."""
    status = documents.queue_insights_regeneration(document_id)
    background_tasks.add_task(documents.regenerate_insights, document_id)
    return status


@router.get(
    "/documents/{document_id}",
    response_model=DocumentStatusResponse,
    dependencies=[Depends(require_backend_auth)],
)
def get_document_status(document_id: str) -> DocumentStatusResponse:
    return documents.read_document_status(document_id)


@router.delete(
    "/documents/{document_id}", dependencies=[Depends(require_backend_auth)]
)
def delete_document(
    document_id: str, background_tasks: BackgroundTasks
) -> dict[str, str]:
    documents.delete_document(document_id, cleanup_storage=False)
    background_tasks.add_task(documents.delete_document_storage, document_id)
    return {"document_id": document_id, "status": "deleted"}


@router.post("/upload", dependencies=[Depends(require_backend_auth)])
async def upload_document(
    background_tasks: BackgroundTasks, file: UploadFile = File(...)
) -> dict[str, str | int]:
    file_bytes = await file.read()
    queued = documents.enqueue_upload(file.filename, file.content_type, file_bytes)
    _schedule_indexing(background_tasks, queued)
    return queued.to_response()


@router.post("/import/url", dependencies=[Depends(require_backend_auth)])
def import_document_from_url(
    payload: UrlImportRequest, background_tasks: BackgroundTasks
) -> dict[str, str | int]:
    queued = documents.enqueue_url_import(payload.url)
    _schedule_indexing(background_tasks, queued)
    return queued.to_response()
