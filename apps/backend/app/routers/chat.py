from __future__ import annotations

import json
from typing import Any

from fastapi import APIRouter, Depends
from fastapi.responses import StreamingResponse

from app.schemas import ChatRequest, ChatResponse
from app.security import require_backend_auth
from app.services import chat as chat_service

router = APIRouter(tags=["chat"])


def sse_event(event: str, payload: dict[str, Any]) -> str:
    return f"event: {event}\ndata: {json.dumps(payload)}\n\n"


@router.post(
    "/chat", response_model=ChatResponse, dependencies=[Depends(require_backend_auth)]
)
def chat_with_document(request: ChatRequest) -> ChatResponse:
    return chat_service.answer_chat(request)


@router.post("/chat/stream", dependencies=[Depends(require_backend_auth)])
def chat_stream_with_document(request: ChatRequest) -> StreamingResponse:
    events = chat_service.stream_chat(request)

    def generate() -> Any:
        for event, payload in events:
            yield sse_event(event, payload)

    return StreamingResponse(generate(), media_type="text/event-stream")
