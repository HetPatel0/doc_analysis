from __future__ import annotations

import json
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse

from app import dependencies as deps
from app.observability import capture_exception
from app.schemas import ChatRequest, ChatResponse
from app.security import require_backend_auth
from app.services import chat as chat_service
from app.services import retrieval

router = APIRouter(tags=["chat"])


def _upstream_error(exc: Exception) -> HTTPException | None:
    """Translate provider quota/billing failures into an actionable message."""
    response = getattr(exc, "response", None)
    status = getattr(response, "status_code", None)
    text = str(exc).lower()

    if status == 402 or "payment required" in text or "billing_no_api_budget" in text:
        return HTTPException(
            status_code=503,
            detail=(
                "The Mistral API account has no credits or budget configured. "
                "Add credits in the Mistral console or use a funded API key."
            ),
        )
    if status == 429 or "rate limit" in text:
        return HTTPException(
            status_code=503,
            detail="Mistral is rate limiting this key. Try again shortly.",
        )
    return None


def _prepare_chat(request: ChatRequest) -> tuple[str, list[str], list[dict]]:
    try:
        return chat_service.prepare_chat(request)
    except Exception as exc:
        mapped = _upstream_error(exc)
        if mapped:
            raise mapped from exc
        raise


def sse_event(event: str, payload: dict[str, Any]) -> str:
    return f"event: {event}\ndata: {json.dumps(payload)}\n\n"


@router.post(
    "/chat", response_model=ChatResponse, dependencies=[Depends(require_backend_auth)]
)
def chat_with_document(request: ChatRequest) -> ChatResponse:
    final_prompt, sources, citations = _prepare_chat(request)
    try:
        response = deps.get_llm().invoke(final_prompt)
    except Exception as exc:
        mapped = _upstream_error(exc)
        if mapped:
            raise mapped from exc
        raise
    return ChatResponse(
        answer=retrieval.with_source_footer(response.content, sources),
        sources=sources,
        citations=citations,
    )


@router.post("/chat/stream", dependencies=[Depends(require_backend_auth)])
def chat_stream_with_document(request: ChatRequest) -> StreamingResponse:
    final_prompt, sources, citations = _prepare_chat(request)

    def generate() -> Any:
        yield sse_event("sources", {"sources": sources, "citations": citations})
        streamed: list[str] = []
        try:
            for chunk in deps.get_llm().stream(final_prompt):
                text = chunk.content if isinstance(chunk.content, str) else ""
                if text:
                    streamed.append(text)
                    yield sse_event("token", {"token": text})
        except Exception as exc:
            capture_exception(exc)
            mapped = _upstream_error(exc)
            yield sse_event(
                "error", {"detail": mapped.detail if mapped else str(exc)}
            )
            return

        full_text = "".join(streamed)
        footer_text = retrieval.with_source_footer(full_text, sources)
        if len(footer_text) > len(full_text):
            yield sse_event("token", {"token": footer_text[len(full_text):]})

        yield sse_event("done", {})

    return StreamingResponse(generate(), media_type="text/event-stream")
