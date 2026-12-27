"""Whole-document cited insights: summary, key points, action items, quiz.

Short documents (<= 12k chars) use a fast single Mistral call. Longer documents
run hierarchical map-reduce over ordered ~10k-char windows (capped at 20 evenly
strided windows across the full document) so chapters 2-N are never silently
dropped. Every bullet and quiz item may carry optional ``page`` / ``chunk``
citations pointing back to the source viewer.

Any failure is non-fatal: the document stays ``ready`` with
``insights_status="unavailable"`` so users can retry via the Regenerate button.
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterable
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Any

from app import dependencies as deps
from app.observability import capture_exception
from app.services import formatting

MAX_SOURCE_CHARS = 12_000
WINDOW_CHARS = 10_000
MAX_WINDOWS = 20
MAP_WORKERS = 4
MAX_LIST_ITEMS = 6
MAX_QUIZ_ITEMS = 5
MAX_SUGGESTED_QUESTIONS = 3
MAX_DIGEST_CHARS = 1_600

SINGLE_PROMPT = """You are analysing a document so the reader gets a clear, cited overview.

Each block begins with a source coordinate label such as [p. 3, chunk 7] or [chunk 7].
Read the document below and reply with STRICT JSON only (no markdown fences,
no commentary) using exactly these keys:

{{
  "summary": "3-5 sentence plain-language summary covering the whole text",
  "key_points": [{{"text": "short key takeaway", "page": 3, "chunk": 7}}],
  "action_items": [{{"text": "concrete action item", "page": 3, "chunk": 7}}],
  "quiz": [{{"question": "question about the document", "answer": "short answer", "page": 3, "chunk": 7}}],
  "suggested_questions": ["specific question answerable by the document", "another question", "third question"]
}}

Rules:
- Include 3-6 key_points, 0-5 action_items ([] if none), 3 quiz questions, and 3 concise suggested_questions (each under 14 words, specific to this document).
- Copy exact integer page and chunk numbers from the label supporting each item (use null if a label omits page or chunk).
- Base everything only on the provided document text.

Document text:
{text}
"""

MAP_PROMPT = """You are summarizing section {index} of {total} of a larger document.

Each block begins with a source coordinate label such as [p. 3, chunk 7] or [chunk 7].
Write 3-5 concise bullet points capturing the key facts, arguments, findings,
or action items in this section. Preserve exact names, numbers, and source
labels like [p. 3, chunk 7] inline next to every bullet.
Reply with plain bullet lines only (no preamble or commentary).

Section text:
{text}
"""

REDUCE_PROMPT = """You are combining section digests from across an entire document into one final cited overview.

Each digest line may include source coordinate labels such as [p. 3, chunk 7] or [chunk 7].
Synthesize the beginning, middle, and end into STRICT JSON only (no markdown
fences, no commentary) using exactly these keys:

{{
  "summary": "4-6 sentence plain-language summary spanning the entire document",
  "key_points": [{{"text": "short key takeaway", "page": 3, "chunk": 7}}],
  "action_items": [{{"text": "concrete action item", "page": 3, "chunk": 7}}],
  "quiz": [{{"question": "question about the document", "answer": "short answer", "page": 3, "chunk": 7}}],
  "suggested_questions": ["specific question answerable by the document", "another question", "third question"]
}}

Rules:
- Include 3-6 key_points spanning different parts of the document, 0-5 action_items ([] if none), 3-5 quiz questions spanning different sections, and 3 concise suggested_questions (each under 14 words, specific to this document).
- Copy exact integer page and chunk numbers from the digest labels supporting each item (use null if unavailable).
- Base everything only on the provided digests.

Section digests:
{digests}
"""

EMPTY_INSIGHTS: dict[str, Any] = {
    "summary": None,
    "key_points": [],
    "action_items": [],
    "quiz": [],
    "suggested_questions": [],
    "insights_coverage": None,
}


def _positive_int(value: Any) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int):
        return value if value > 0 else None
    if isinstance(value, str):
        stripped = value.strip()
        if stripped.isdigit():
            parsed = int(stripped)
            return parsed if parsed > 0 else None
    return None


def _format_chunk_block(chunk: Any, fallback_index: int) -> tuple[str, int]:
    """Return ``(labeled_block, raw_text_len)`` for a LangChain-like chunk."""
    text = (getattr(chunk, "page_content", "") or "").strip()
    if not text:
        return "", 0

    raw_meta = getattr(chunk, "metadata", None)
    metadata = dict(raw_meta) if isinstance(raw_meta, dict) else {}
    if not isinstance(metadata.get("chunk_index"), int):
        metadata["chunk_index"] = fallback_index

    label = formatting.source_label(metadata)
    return f"[{label}]\n{text}", len(text)


def _select_strided_indices(total: int, limit: int) -> list[int]:
    """Pick ``limit`` evenly spaced indices spanning ``0`` .. ``total - 1``."""
    if total <= limit:
        return list(range(total))
    if limit <= 1:
        return [0]
    return [round(i * (total - 1) / (limit - 1)) for i in range(limit)]


def _build_windows(
    entries: list[tuple[str, int]],
    *,
    window_chars: int = WINDOW_CHARS,
    max_windows: int = MAX_WINDOWS,
) -> tuple[list[tuple[str, int]], float]:
    """Group formatted chunks into ordered windows and compute char coverage."""
    total_chars = sum(length for _, length in entries)
    if total_chars == 0:
        return [], 0.0

    windows: list[tuple[str, int]] = []
    current_blocks: list[str] = []
    current_size = 0
    current_raw = 0

    for block, raw_len in entries:
        block_len = len(block)
        if current_blocks and current_size + block_len + 2 > window_chars:
            windows.append(("\n\n".join(current_blocks), current_raw))
            current_blocks = []
            current_size = 0
            current_raw = 0
        current_blocks.append(block)
        current_size += block_len + (2 if current_size else 0)
        current_raw += raw_len

    if current_blocks:
        windows.append(("\n\n".join(current_blocks), current_raw))

    indices = _select_strided_indices(len(windows), max_windows)
    selected = [windows[i] for i in indices]
    covered_chars = sum(raw_len for _, raw_len in selected)
    coverage = round(min(1.0, max(0.0, covered_chars / total_chars)), 4)
    return selected, coverage


def _extract_inline_citation(text: str) -> tuple[int | None, int | None]:
    page: int | None = None
    chunk: int | None = None
    page_match = re.search(r"\bp\.\s*(\d+)", text, re.IGNORECASE)
    if page_match:
        page = _positive_int(page_match.group(1))
    chunk_match = re.search(r"\bchunk\s*(\d+)", text, re.IGNORECASE)
    if chunk_match:
        chunk = _positive_int(chunk_match.group(1))
    return page, chunk


def _parse_json(raw: str) -> dict[str, Any] | None:
    text = raw.strip()
    if text.startswith("```"):
        text = re.sub(r"^```[a-zA-Z]*\s*", "", text)
        text = re.sub(r"\s*```$", "", text)

    start = text.find("{")
    end = text.rfind("}")
    if start == -1 or end == -1 or end <= start:
        return None

    try:
        payload = json.loads(text[start : end + 1])
    except json.JSONDecodeError:
        return None

    return payload if isinstance(payload, dict) else None


def _cited_items(value: Any, limit: int = MAX_LIST_ITEMS) -> list[dict[str, Any]]:
    if not isinstance(value, list):
        return []

    items: list[dict[str, Any]] = []
    for entry in value:
        if isinstance(entry, str):
            text = entry.strip()[:400]
            if not text:
                continue
            page, chunk = _extract_inline_citation(text)
            items.append({"text": text, "page": page, "chunk": chunk})
        elif isinstance(entry, dict):
            raw_text = entry.get("text")
            if not isinstance(raw_text, str) or not raw_text.strip():
                continue
            text = raw_text.strip()[:400]
            page = _positive_int(entry.get("page"))
            chunk = _positive_int(entry.get("chunk"))
            if page is None and chunk is None:
                page, chunk = _extract_inline_citation(text)
            items.append({"text": text, "page": page, "chunk": chunk})
        if len(items) >= limit:
            break
    return items


def _quiz(value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, list):
        return []

    questions: list[dict[str, Any]] = []
    for item in value:
        if not isinstance(item, dict):
            continue
        question = item.get("question")
        answer = item.get("answer")
        if not isinstance(question, str) or not question.strip():
            continue
        clean_answer = (answer if isinstance(answer, str) else "").strip()[:600]
        page = _positive_int(item.get("page"))
        chunk = _positive_int(item.get("chunk"))
        if page is None and chunk is None:
            page, chunk = _extract_inline_citation(clean_answer)
        questions.append(
            {
                "question": question.strip()[:400],
                "answer": clean_answer,
                "page": page,
                "chunk": chunk,
            }
        )
        if len(questions) >= MAX_QUIZ_ITEMS:
            break
    return questions


def _suggested_questions(value: Any, limit: int = MAX_SUGGESTED_QUESTIONS) -> list[str]:
    if not isinstance(value, list):
        return []

    questions: list[str] = []
    seen: set[str] = set()
    for entry in value:
        if not isinstance(entry, str):
            continue
        cleaned = re.sub(r"^\s*(?:[-*•]|\d+[.)])\s*", "", entry).strip()
        cleaned = cleaned.strip("\"'“”").strip()[:200]
        if not cleaned:
            continue
        key = cleaned.lower()
        if key in seen:
            continue
        seen.add(key)
        questions.append(cleaned)
        if len(questions) >= limit:
            break
    return questions


def _response_text(response: Any) -> str:
    content = getattr(response, "content", response)
    return content if isinstance(content, str) else str(content)


def _parse_insights_payload(
    raw: str, *, coverage: float
) -> dict[str, Any]:
    payload = _parse_json(raw)
    if not payload:
        return dict(EMPTY_INSIGHTS)

    summary = payload.get("summary")
    result = {
        "summary": summary.strip()[:4000] if isinstance(summary, str) and summary.strip() else None,
        "key_points": _cited_items(payload.get("key_points")),
        "action_items": _cited_items(payload.get("action_items")),
        "quiz": _quiz(payload.get("quiz")),
        "suggested_questions": _suggested_questions(payload.get("suggested_questions")),
        "insights_coverage": coverage,
    }
    has_content = any(
        result.get(key) for key in ("summary", "key_points", "action_items", "quiz")
    )
    if not has_content:
        return dict(EMPTY_INSIGHTS)
    return result


def _invoke_map_window(
    index: int, total: int, window_text: str
) -> tuple[int, str]:
    prompt = MAP_PROMPT.format(index=index + 1, total=total, text=window_text)
    digest = _response_text(deps.get_llm().invoke(prompt)).strip()
    return index, digest[:MAX_DIGEST_CHARS]


def _generate_map_reduce(
    entries: list[tuple[str, int]], total_chars: int
) -> dict[str, Any]:
    windows, _ = _build_windows(entries)
    if not windows:
        return dict(EMPTY_INSIGHTS)

    total_windows = len(windows)
    workers = max(1, min(MAP_WORKERS, total_windows))
    digests: dict[int, str] = {}
    succeeded_chars = 0

    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {
            pool.submit(_invoke_map_window, idx, total_windows, text): (idx, raw_len)
            for idx, (text, raw_len) in enumerate(windows)
        }
        for future in as_completed(futures):
            idx, raw_len = futures[future]
            try:
                _, digest = future.result()
                if digest:
                    digests[idx] = digest
                    succeeded_chars += raw_len
            except Exception as exc:
                capture_exception(exc)

    if not digests:
        return dict(EMPTY_INSIGHTS)

    ordered_sections = [
        f"### Section {idx + 1} of {total_windows}\n{digests[idx]}"
        for idx in sorted(digests)
    ]
    coverage = round(min(1.0, max(0.0, succeeded_chars / total_chars)), 4)

    try:
        raw = _response_text(
            deps.get_llm().invoke(
                REDUCE_PROMPT.format(digests="\n\n".join(ordered_sections))
            )
        )
    except Exception as exc:
        capture_exception(exc)
        return dict(EMPTY_INSIGHTS)

    return _parse_insights_payload(raw, coverage=coverage)


def generate_insights(chunks: Iterable[Any]) -> dict[str, Any]:
    """Return cited summary/key_points/action_items/quiz/coverage for chunks."""
    entries: list[tuple[str, int]] = []
    for index, chunk in enumerate(chunks):
        block, raw_len = _format_chunk_block(chunk, index)
        if block:
            entries.append((block, raw_len))

    total_chars = sum(length for _, length in entries)
    if total_chars == 0:
        return dict(EMPTY_INSIGHTS)

    if total_chars <= MAX_SOURCE_CHARS:
        text = "\n\n".join(block for block, _ in entries)
        try:
            raw = _response_text(
                deps.get_llm().invoke(SINGLE_PROMPT.format(text=text))
            )
        except Exception as exc:  # insights must never fail indexing
            capture_exception(exc)
            return dict(EMPTY_INSIGHTS)
        return _parse_insights_payload(raw, coverage=1.0)

    return _generate_map_reduce(entries, total_chars)
