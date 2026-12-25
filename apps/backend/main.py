"""Bookify API entrypoint.

Thin composition root: app factory, lifespan, middleware, router mounting.
Business logic lives in `app/services/*`, HTTP layer in `app/routers/*`.
Run with: uvicorn main:app (from apps/backend)
"""

from __future__ import annotations

import asyncio
import logging
import threading
import time
from contextlib import asynccontextmanager, suppress

from app import dependencies as deps
from app.config import settings
from app.observability import (
    REQUEST_ID_HEADER,
    configure_logging,
    init_sentry,
    reset_request_id,
    sanitize_request_id,
    set_request_id,
    set_request_id_scope,
)
from app.routers import chat, documents, health
from app.services import chunking
from app.services import documents as documents_service
from app.services.errors import ServiceError
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

configure_logging()
init_sentry()
logger = logging.getLogger(__name__)


def _warm_dependencies() -> None:
    """Load the heavy stack off the request path.

    tiktoken's first use can fetch its vocab file and LangChain imports are
    slow. Doing this in a background thread keeps the health check fast while
    the first upload/chat still finds everything warm.
    """
    try:
        deps.get_indexing_dependencies()
        deps.get_embedding_model()
        deps.get_prompt()
        chunking.warm()
        logger.info("dependency warm-up finished")
    except Exception:
        logger.exception("dependency warm-up failed; requests will warm lazily")


@asynccontextmanager
async def lifespan(app: FastAPI):
    settings.validate_production_config()
    settings.ensure_storage_dirs()
    if settings.warm_on_startup:
        threading.Thread(
            target=_warm_dependencies,
            name="bookify-warmup",
            daemon=True,
        ).start()

    watchdog_task = None
    if settings.index_auto_retry:
        watchdog_task = asyncio.create_task(documents_service.watchdog_loop())

    try:
        yield
    finally:
        if watchdog_task:
            watchdog_task.cancel()
            with suppress(asyncio.CancelledError):
                await watchdog_task


app = FastAPI(title="Bookify API", version="0.1.0", lifespan=lifespan)


@app.exception_handler(ServiceError)
def service_error_handler(_request: Request, exc: ServiceError) -> JSONResponse:
    return JSONResponse(status_code=exc.status_code, content={"detail": str(exc)})


@app.middleware("http")
async def request_context_middleware(request: Request, call_next):
    request_id = sanitize_request_id(request.headers.get(REQUEST_ID_HEADER))
    token = set_request_id(request_id)
    set_request_id_scope(request_id)
    started = time.perf_counter()
    path = request.url.path
    method = request.method
    try:
        response = await call_next(request)
    except Exception:
        duration_ms = round((time.perf_counter() - started) * 1000, 2)
        logger.exception(
            "%s %s failed with unhandled exception in %.2fms",
            method,
            path,
            duration_ms,
            extra={
                "event": "http_request_error",
                "method": method,
                "path": path,
                "status_code": 500,
                "duration_ms": duration_ms,
            },
        )
        raise
    else:
        duration_ms = round((time.perf_counter() - started) * 1000, 2)
        response.headers[REQUEST_ID_HEADER] = request_id
        status_code = response.status_code
        if path == "/health" and status_code < 400:
            log_fn = logger.debug
        elif status_code >= 500:
            log_fn = logger.error
        elif status_code >= 400:
            log_fn = logger.warning
        else:
            log_fn = logger.info
        log_fn(
            "%s %s -> %d in %.2fms",
            method,
            path,
            status_code,
            duration_ms,
            extra={
                "event": "http_request",
                "method": method,
                "path": path,
                "status_code": status_code,
                "duration_ms": duration_ms,
            },
        )
        return response
    finally:
        reset_request_id(token)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(health.router)
app.include_router(documents.router)
app.include_router(chat.router)
