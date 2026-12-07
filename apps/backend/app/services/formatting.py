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


def build_citations(docs: list[Any]) -> list[dict[str, Any]]:
    """Structured citation metadata for clickable page references."""
    citations: list[dict[str, Any]] = []
    seen: set[tuple[str, int | None]] = set()

    for doc in docs:
        page_number = doc.metadata.get("page_number") or normalize_page_number(
            doc.metadata
        )
        chunk_index = doc.metadata.get("chunk_index")
        label = source_label(doc.metadata)
        key = (label, page_number)
        if key in seen:
            continue
        seen.add(key)
        citations.append(
            {
                "label": label,
                "page": page_number,
                "chunk": chunk_index + 1 if isinstance(chunk_index, int) else None,
            }
        )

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
