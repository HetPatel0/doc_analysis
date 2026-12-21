"""Prompt, context, history, and citation formatting helpers."""

from __future__ import annotations

import re
from typing import Any


def normalize_page_number(metadata: dict[str, Any]) -> int | None:
    page = metadata.get("page")
    if isinstance(page, int):
        return page + 1
    if isinstance(page, str) and page.isdigit():
        return int(page) + 1
    return None


def source_label(metadata: dict[str, Any]) -> str:
    page_number = metadata.get("page_number") or normalize_page_number(metadata)
    chunk_index = metadata.get("chunk_index")

    parts: list[str] = []
    if page_number:
        parts.append(f"p. {page_number}")
    if isinstance(chunk_index, int):
        parts.append(f"chunk {chunk_index + 1}")

    return ", ".join(parts) if parts else "document"


def format_context(docs: list[Any]) -> tuple[str, list[str]]:
    context_blocks: list[str] = []
    sources: list[str] = []

    for doc in docs:
        label = source_label(doc.metadata)
        if label not in sources:
            sources.append(label)
        context_blocks.append(f"[{label}]\n{doc.page_content.strip()}")

    return "\n\n".join(context_blocks), sources


SNIPPET_MAX_CHARS = 320

_SNIPPET_STOPWORDS = {
    "a",
    "an",
    "and",
    "are",
    "as",
    "at",
    "be",
    "by",
    "for",
    "from",
    "how",
    "in",
    "is",
    "it",
    "of",
    "on",
    "or",
    "that",
    "the",
    "this",
    "to",
    "was",
    "what",
    "when",
    "where",
    "which",
    "who",
    "why",
    "with",
}


def _query_terms(query: str | None) -> set[str]:
    if not query:
        return set()
    tokens = re.findall(r"[a-z0-9]+", query.lower())
    meaningful = {t for t in tokens if len(t) >= 2 and t not in _SNIPPET_STOPWORDS}
    return meaningful or {t for t in tokens if len(t) >= 2}


def _truncate_cleanly(text: str, max_chars: int) -> str:
    if len(text) <= max_chars:
        return text
    budget = max(max_chars - 1, 1)
    cut = text[:budget].rstrip()
    last_space = cut.rfind(" ")
    if last_space >= int(budget * 0.6):
        cut = cut[:last_space].rstrip()
    return f"{cut}…"


def extract_snippet(
    text: str | None,
    query: str | None = None,
    *,
    max_chars: int = SNIPPET_MAX_CHARS,
) -> str | None:
    """Return a clean, query-relevant excerpt capped at ``max_chars``."""
    cleaned = re.sub(r"\s+", " ", text or "").strip()
    if not cleaned:
        return None
    if len(cleaned) <= max_chars:
        return cleaned

    terms = _query_terms(query)
    if not terms:
        return _truncate_cleanly(cleaned, max_chars)

    sentences = [s.strip() for s in re.split(r"(?<=[.!?])\s+", cleaned) if s.strip()]
    if len(sentences) <= 1:
        return _truncate_cleanly(cleaned, max_chars)

    best_index = 0
    best_score = -1
    for index, sentence in enumerate(sentences):
        sentence_terms = set(re.findall(r"[a-z0-9]+", sentence.lower()))
        score = len(terms & sentence_terms)
        if score > best_score:
            best_score = score
            best_index = index

    if best_score <= 0:
        return _truncate_cleanly(cleaned, max_chars)

    chosen = sentences[best_index]
    if len(chosen) > max_chars:
        return _truncate_cleanly(chosen, max_chars)

    # Append following sentence(s) if they fit neatly inside the budget.
    for next_sentence in sentences[best_index + 1 :]:
        candidate = f"{chosen} {next_sentence}"
        if len(candidate) <= max_chars:
            chosen = candidate
        else:
            break

    return chosen


def build_citations(
    docs: list[Any],
    query: str | None = None,
) -> list[dict[str, Any]]:
    """Structured citation metadata for clickable page references."""
    citations: list[dict[str, Any]] = []
    seen: set[tuple[str, int | None]] = set()

    for doc in docs:
        metadata = getattr(doc, "metadata", None) or {}
        page_number = metadata.get("page_number") or normalize_page_number(metadata)
        chunk_index = metadata.get("chunk_index")
        label = source_label(metadata)
        key = (label, page_number)
        if key in seen:
            continue
        seen.add(key)
        entry: dict[str, Any] = {
            "label": label,
            "page": page_number,
            "chunk": chunk_index + 1 if isinstance(chunk_index, int) else None,
            "snippet": extract_snippet(getattr(doc, "page_content", None), query=query),
        }
        source_document_id = metadata.get("document_id")
        if isinstance(source_document_id, str) and source_document_id:
            entry["source_document_id"] = source_document_id
        citations.append(entry)

    return citations


def format_history(history: list[dict[str, str]]) -> str:
    lines: list[str] = []

    for item in history[-6:]:
        role = item.get("role", "").strip().lower()
        content = item.get("content", "").strip()
        if role not in {"user", "assistant"} or not content:
            continue
        lines.append(f"{role.title()}: {content[:800]}")

    return "\n".join(lines) if lines else "No previous conversation."


def with_source_footer(answer: Any, sources: list[str]) -> str:
    text = answer if isinstance(answer, str) else str(answer)
    if not sources or "I could not find the answer in the document." in text:
        return text
    if re.search(r"\[(p\.|document)", text, flags=re.IGNORECASE):
        return text
    return f"{text}\n\nSources: {', '.join(sources)}"
