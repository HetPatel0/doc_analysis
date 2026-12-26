from __future__ import annotations

import logging
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from app import dependencies as deps
from app.config import settings
from app.schemas import ChatRequest
from app.services import formatting, retrieval

logger = logging.getLogger(__name__)

MAX_REWRITE_CHARS = 512

FOLLOW_UP_PREFIXES = (
    "and ",
    "also ",
    "what about",
    "how about",
    "then ",
    "so ",
)
ANAPHORS = frozenset(
    {
        "it",
        "its",
        "that",
        "this",
        "they",
        "them",
        "their",
        "those",
        "these",
        "he",
        "she",
        "him",
        "her",
        "same",
        "above",
        "previous",
    }
)


def build_retrieval_query(request: ChatRequest) -> str:
    recent_user_turns = [
        item.get("content", "").strip()
        for item in request.history[-6:]
        if item.get("role") == "user" and item.get("content", "").strip()
    ]
    return "\n".join([*recent_user_turns, request.message.strip()])


def useful_history(history: list[dict[str, str]]) -> bool:
    """True when earlier user turns give the rewriter something to resolve."""
    return any(
        item.get("role") == "user"
        and len(retrieval.tokenize(item.get("content", ""))) >= 2
        for item in history
    )


def is_concrete_question(message: str) -> bool:
    """Heuristic for "this question stands on its own"."""
    tokens = retrieval.tokenize(message)
    if len(tokens) < 2:
        return False

    lowered = message.strip().lower()
    if any(lowered.startswith(prefix) for prefix in FOLLOW_UP_PREFIXES):
        return False

    raw = retrieval.TOKEN_RE.findall(lowered)
    return not any(token in ANAPHORS for token in raw)


def should_rewrite_query(request: ChatRequest) -> bool:
    """Rewrite only when earlier turns exist and the question needs resolution."""
    return useful_history(request.history) and not is_concrete_question(
        request.message
    )


def _clean_rewrite(raw: Any) -> str:
    """Take the model's first useful line and strip common formatting noise."""
    if not isinstance(raw, str):
        return ""
    text = raw.strip()
    if not text:
        return ""

    text = text.splitlines()[0].strip()
    for prefix in ("query:", "search query:", "rewritten question:"):
        if text.lower().startswith(prefix):
            text = text[len(prefix) :].strip()
    text = text.strip("`'\" ").strip()
    return text[:MAX_REWRITE_CHARS]


def _invoke_with_timeout(prompt: Any, timeout: float, llm: Any | None = None) -> Any:
    """Run the rewrite in a worker thread so a slow call cannot block chat."""
    model = llm or deps.get_llm()
    executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="rag-rewrite")
    future = executor.submit(lambda: model.invoke(prompt))
    try:
        return future.result(timeout=timeout)
    finally:
        # A timed-out request may still finish in the background; never join it
        # on the request path.
        executor.shutdown(wait=False, cancel_futures=True)


def rewrite_query(request: ChatRequest, *, llm: Any | None = None) -> str:
    """Build the query used for retrieval, falling back to deterministic concatenation.

    Any error, timeout or empty model output returns
    :func:`build_retrieval_query` (recent user turns + current question).
    """
    fallback = build_retrieval_query(request)

    if not settings.query_rewrite:
        return fallback
    if not should_rewrite_query(request):
        return fallback

    try:
        prompt = deps.get_query_rewrite_prompt().invoke(
            {
                "history": formatting.format_history(request.history),
                "question": request.message,
            }
        )
        response = _invoke_with_timeout(
            prompt, settings.query_rewrite_timeout_seconds, llm=llm
        )
        rewritten = _clean_rewrite(getattr(response, "content", response))
    except Exception as exc:  # timeout, network, bad prompt, bad model output
        logger.warning("query rewrite failed, using deterministic query: %s", exc)
        return fallback

    return rewritten or fallback
