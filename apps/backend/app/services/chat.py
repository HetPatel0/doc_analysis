from __future__ import annotations

import logging
import re
import time
from collections.abc import Iterator
from typing import Any

from app import dependencies as deps
from app.config import settings
from app.observability import add_breadcrumb, capture_exception, set_document_context
from app.schemas import ChatRequest, ChatResponse
from app.services import documents, formatting, query_rewrite, retrieval, upstream
from app.services.errors import UpstreamServiceError
from app.services.store import Store, get_store

logger = logging.getLogger(__name__)


def _translate_upstream_error(
    exc: Exception, *, service: str = "Mistral's service"
) -> UpstreamServiceError | None:
    """Translate provider errors (including wrapped RetryErrors) into domain errors."""
    return upstream.translate_upstream_error(exc, service=service)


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
    query_embedding: list[float] | None = None
    embed_error: Exception | None = None
    retrieval_mode = "hybrid" if settings.hybrid_sql_enabled else "dense"
    try:
        query_embedding = upstream.call_with_transient_retry(
            lambda: embedder.embed_query(retrieval_query),
            max_retries=settings.chat_embedding_max_retries,
            base_delay=0.4,
            label="query embedding",
        )
    except Exception as exc:
        if settings.chat_fts_fallback_enabled and upstream.is_transient_upstream_error(
            exc
        ):
            embed_error = exc
            retrieval_mode = "fts_fallback"
        else:
            mapped = _translate_upstream_error(
                exc, service="Mistral's embedding service"
            )
            if mapped:
                raise mapped from exc
            raise
    embed_seconds = time.perf_counter() - step

    step = time.perf_counter()
    if query_embedding is None:
        retrieved_docs = (
            active_store.fts_search(
                request.document_id, retrieval_query, candidate_k
            )
            if hasattr(active_store, "fts_search")
            else []
        )
        if not retrieved_docs and embed_error is not None:
            mapped = _translate_upstream_error(
                embed_error, service="Mistral's embedding service"
            )
            if mapped:
                raise mapped from embed_error
            raise embed_error
        logger.warning(
            "chat %s fell back to FTS-only retrieval (%d candidates) after embedding failure: %s",
            request.document_id,
            len(retrieved_docs),
            embed_error,
            extra={
                "event": "chat_fts_fallback",
                "document_id": request.document_id,
            },
        )
        add_breadcrumb(
            "retrieval",
            "Fell back to FTS-only retrieval after embedding error",
            level="warning",
            data={
                "document_id": request.document_id,
                "candidates": len(retrieved_docs),
            },
        )
    elif settings.hybrid_sql_enabled:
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
        "chat %s retrieval mode=%s rewrite=%.3fs embed=%.3fs search=%.3fs candidates=%d",
        request.document_id,
        retrieval_mode,
        rewrite_seconds,
        embed_seconds,
        search_seconds,
        len(retrieved_docs),
        extra={
            "event": "chat_retrieval",
            "document_id": request.document_id,
            "chunks": len(docs),
            "mode": retrieval_mode,
        },
    )
    add_breadcrumb(
        "retrieval",
        "Chat retrieval completed",
        data={
            "document_id": request.document_id,
            "candidates": len(retrieved_docs),
            "top_k": len(docs),
            "mode": retrieval_mode,
        },
    )
    return (
        docs,
        formatting.build_citations(docs, query=retrieval_query),
        retrieval_query,
    )


REFUSAL_SENTENCE = "I could not find the answer in the document."
MAX_FOLLOWUPS = 3


def is_refusal(text: str) -> bool:
    """Return True when the assistant refused to answer from the document."""
    return REFUSAL_SENTENCE.lower() in (text or "").lower()


def _parse_followups(raw: str, limit: int = MAX_FOLLOWUPS) -> list[str]:
    questions: list[str] = []
    seen: set[str] = set()
    for line in (raw or "").splitlines():
        cleaned = re.sub(r"^\s*(?:[-*•]|\d+[.)])\s*", "", line).strip()
        cleaned = cleaned.strip("\"'“”").strip()[:160]
        if not cleaned or len(cleaned) < 5:
            continue
        key = cleaned.lower()
        if key in seen:
            continue
        seen.add(key)
        questions.append(cleaned)
        if len(questions) >= limit:
            break
    return questions


def generate_followups(
    question: str,
    answer: str,
    context: str,
    *,
    llm: Any | None = None,
) -> list[str]:
    """Best-effort generation of 2-3 short follow-up questions after a reply."""
    if not settings.followups_enabled or not answer.strip() or is_refusal(answer):
        return []

    model = llm or deps.get_llm()
    prompt = deps.get_followups_prompt().invoke(
        {
            "question": question[:400],
            "answer": answer[:1200],
            "context": context[:2000],
        }
    )
    response = model.invoke(prompt)
    content = getattr(response, "content", response)
    raw = content if isinstance(content, str) else str(content)
    return _parse_followups(raw)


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
    prompt_template = (
        deps.get_prompt()
        if request.mode == "balanced"
        else deps.get_prompt(request.mode)
    )
    final_prompt = prompt_template.invoke(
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
    context_excerpt = "\n".join(
        str(c["snippet"]) for c in citations if isinstance(c, dict) and c.get("snippet")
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

        if settings.followups_enabled and full_text.strip() and not is_refusal(full_text):
            try:
                questions = generate_followups(
                    request.message, full_text, context_excerpt, llm=model
                )
                if questions:
                    yield ("followups", {"questions": questions})
            except Exception as exc:
                logger.debug(
                    "follow-up generation failed for %s: %s",
                    request.document_id,
                    exc,
                )

    return generate()
