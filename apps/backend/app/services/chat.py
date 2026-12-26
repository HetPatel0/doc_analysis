from __future__ import annotations

import logging
import time
from collections.abc import Iterator
from typing import Any

from app import dependencies as deps
from app.config import settings
from app.observability import add_breadcrumb, capture_exception, set_document_context
from app.schemas import ChatRequest, ChatResponse
from app.services import documents, formatting, query_rewrite, retrieval
from app.services.errors import UpstreamServiceError
from app.services.store import Store, get_store

logger = logging.getLogger(__name__)


def _translate_upstream_error(exc: Exception) -> UpstreamServiceError | None:
    """Translate provider quota/billing failures into an actionable domain error."""
    response = getattr(exc, "response", None)
    status = getattr(response, "status_code", None)
    text = str(exc).lower()

    if status == 402 or "payment required" in text or "billing_no_api_budget" in text:
        add_breadcrumb(
            "upstream",
            "Mistral quota/billing error (402)",
            level="error",
            data={"status_code": 402},
        )
        return UpstreamServiceError(
            "The Mistral API account has no credits or budget configured. "
            "Add credits in the Mistral console or use a funded API key."
        )
    if status == 429 or "rate limit" in text:
        add_breadcrumb(
            "upstream",
            "Mistral rate limit error (429)",
            level="warning",
            data={"status_code": 429},
        )
        return UpstreamServiceError(
            "Mistral is rate limiting this key. Try again shortly."
        )
    return None


def retrieve(
    request: ChatRequest,
    *,
    store: Store | None = None,
    embedding_model: Any | None = None,
) -> tuple[list[Any], list[dict[str, Any]]]:
    """Hybrid retrieval for one chat turn."""
    docs, citations, _ = retrieve_with_query(
        request, store=store, embedding_model=embedding_model
    )
    return docs, citations


def retrieve_with_query(
    request: ChatRequest,
    *,
    store: Store | None = None,
    embedding_model: Any | None = None,
) -> tuple[list[Any], list[dict[str, Any]], str]:
    """Like :func:`retrieve`, but also returns the query that was searched."""
    active_store = store or get_store()
    set_document_context(request.document_id)
    documents.ensure_document_exists(request.document_id, store=active_store)

    step = time.perf_counter()
    retrieval_query = query_rewrite.rewrite_query(request)
    rewrite_seconds = time.perf_counter() - step

    candidate_k = max(settings.retrieval_fetch_k * 2, 20)
    step = time.perf_counter()
    embedder = embedding_model or deps.get_embedding_model()
    query_embedding = embedder.embed_query(retrieval_query)
    embed_seconds = time.perf_counter() - step

    step = time.perf_counter()
    if settings.hybrid_sql_enabled:
        retrieved_docs = active_store.hybrid_search(
            request.document_id,
            retrieval_query,
            query_embedding,
            candidate_k,
            rrf_k=settings.retrieval_rrf_k,
        )
    else:
        retrieved_docs = active_store.similarity_search(
            request.document_id, query_embedding, candidate_k
        )
    search_seconds = time.perf_counter() - step

    docs = retrieval.rerank_documents(
        retrieved_docs,
        retrieval_query,
        settings.retrieval_top_k,
        rrf_k=settings.retrieval_rrf_k,
    )
    logger.info(
        "chat %s retrieval hybrid=%s rewrite=%.3fs embed=%.3fs search=%.3fs candidates=%d",
        request.document_id,
        settings.hybrid_sql_enabled,
        rewrite_seconds,
        embed_seconds,
        search_seconds,
        len(retrieved_docs),
        extra={
            "event": "chat_retrieval",
            "document_id": request.document_id,
            "chunks": len(docs),
        },
    )
    add_breadcrumb(
        "retrieval",
        "Chat retrieval completed",
        data={
            "document_id": request.document_id,
            "candidates": len(retrieved_docs),
            "top_k": len(docs),
        },
    )
    return (
        docs,
        formatting.build_citations(docs, query=retrieval_query),
        retrieval_query,
    )


def prepare_chat(
    request: ChatRequest,
    *,
    store: Store | None = None,
    embedding_model: Any | None = None,
) -> tuple[Any, list[str], list[dict[str, Any]]]:
    """Run retrieval and build the final prompt (shared by /chat + /chat/stream)."""
    try:
        docs, citations = retrieve(
            request, store=store, embedding_model=embedding_model
        )
    except Exception as exc:
        mapped = _translate_upstream_error(exc)
        if mapped:
            raise mapped from exc
        raise

    context, sources = formatting.format_context(docs)
    final_prompt = deps.get_prompt().invoke(
        {
            "context": context,
            "history": formatting.format_history(request.history),
            "question": request.message,
        }
    )
    return final_prompt, sources, citations


def answer_chat(
    request: ChatRequest,
    *,
    llm: Any | None = None,
    store: Store | None = None,
    embedding_model: Any | None = None,
) -> ChatResponse:
    """Run retrieval and generate a complete chat response with source footer."""
    final_prompt, sources, citations = prepare_chat(
        request, store=store, embedding_model=embedding_model
    )
    model = llm or deps.get_llm()
    try:
        response = model.invoke(final_prompt)
    except Exception as exc:
        mapped = _translate_upstream_error(exc)
        if mapped:
            raise mapped from exc
        raise
    return ChatResponse(
        answer=formatting.with_source_footer(response.content, sources),
        sources=sources,
        citations=citations,
    )


def stream_chat(
    request: ChatRequest,
    *,
    llm: Any | None = None,
    store: Store | None = None,
    embedding_model: Any | None = None,
) -> Iterator[tuple[str, dict[str, Any]]]:
    """Yield ``(event, payload)`` pairs for a streaming chat turn."""
    final_prompt, sources, citations = prepare_chat(
        request, store=store, embedding_model=embedding_model
    )
    model = llm or deps.get_llm()

    def generate() -> Iterator[tuple[str, dict[str, Any]]]:
        yield ("sources", {"sources": sources, "citations": citations})
        streamed: list[str] = []
        try:
            for chunk in model.stream(final_prompt):
                text = chunk.content if isinstance(chunk.content, str) else ""
                if text:
                    streamed.append(text)
                    yield ("token", {"token": text})
        except Exception as exc:
            capture_exception(exc)
            mapped = _translate_upstream_error(exc)
            yield ("error", {"detail": str(mapped) if mapped else str(exc)})
            return

        full_text = "".join(streamed)
        footer_text = formatting.with_source_footer(full_text, sources)
        if len(footer_text) > len(full_text):
            yield ("token", {"token": footer_text[len(full_text) :]})
        yield ("done", {})

    return generate()
