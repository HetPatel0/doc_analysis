"""Chunking strategies for document indexing.

``recursive`` is the original size-based splitter: it cuts at the last
paragraph/sentence/word boundary that fits inside ``RAG_CHUNK_SIZE`` tokens.
``semantic`` groups sentences where their embeddings stay similar and cuts
where the topic changes, then applies the same hard size cap as a fallback.

Both strategies return ``Document`` objects with the source metadata intact, so
the rest of indexing (embedding, pgvector storage, citations) is unchanged.
Semantic chunking is opt-in via ``RAG_CHUNK_STRATEGY=semantic``; any failure
falls back to the recursive splitter rather than failing an upload.
"""

from __future__ import annotations

import logging
import math
import re
from bisect import bisect_left
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from functools import lru_cache
from typing import Any

from langchain_core.documents import Document

from app import dependencies as deps
from app.config import settings
from app.services.primitives import cosine_distance, embed_batched

logger = logging.getLogger(__name__)

STRATEGIES = frozenset({"recursive", "semantic"})
DEFAULT_STRATEGY = "recursive"

# Abbreviations whose trailing full stop must not end a sentence.
_ABBREVIATIONS = (
    "e.g.",
    "i.e.",
    "etc.",
    "vs.",
    "Mr.",
    "Mrs.",
    "Ms.",
    "Dr.",
    "Prof.",
    "Inc.",
    "Ltd.",
    "Co.",
    "U.S.",
    "U.K.",
    "No.",
)
_ABBREVIATION_RE = re.compile(
    "|".join(re.escape(item) for item in _ABBREVIATIONS), re.IGNORECASE
)
_PROTECTED_DOT = "\u0000"
_SENTENCE_BOUNDARY_RE = re.compile(r"(?<=[.!?])\s+(?=[A-Z0-9\"'“(\[])")
_BULLET_LINE_RE = re.compile(r"^(?:[-*•]|\d+[.)])\s+")
_PARAGRAPH_RE = re.compile(r"\n\s*\n")


@dataclass(frozen=True)
class _Sentence:
    text: str
    paragraph: int
    start: int = 0


def _collapse_whitespace(text: str) -> str:
    return " ".join(text.split())


def _normalize_newlines(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n")


@dataclass(frozen=True)
class _CollapsedText:
    """Whitespace-collapsed text with the source offset of every character.

    Sentence splitting rewrites line-wraps and paragraph gaps as single
    spaces. Collapsing both sides the same way lets us locate normalized
    pieces back in the page/document text and recover exact ``start_index``
    offsets for the text viewer.
    """

    text: str
    offsets: tuple[int, ...]

    @classmethod
    def from_text(cls, text: str) -> _CollapsedText:
        chars: list[str] = []
        offsets: list[int] = []
        for index, char in enumerate(text):
            if char.isspace():
                if chars and chars[-1] != " ":
                    chars.append(" ")
                    offsets.append(index)
            else:
                chars.append(char)
                offsets.append(index)
        if chars and chars[-1] == " ":
            chars.pop()
            offsets.pop()
        return cls("".join(chars), tuple(offsets))

    def position_at(self, offset: int) -> int:
        """Collapsed index of the first character at or after ``offset``."""
        return bisect_left(self.offsets, offset)

    def locate(self, needle: str, cursor: int = 0) -> tuple[int, int] | None:
        """Return ``(source_offset, next_cursor)`` for ``needle``."""
        collapsed = _collapse_whitespace(needle)
        if not collapsed or not self.offsets:
            return None
        position = self.text.find(collapsed, cursor)
        if position == -1:
            return None
        return self.offsets[position], position + len(collapsed)

    def offset_at(self, collapsed_position: int, fallback: int) -> int:
        if not self.offsets:
            return fallback
        clamped = max(0, min(collapsed_position, len(self.offsets) - 1))
        return self.offsets[clamped]


@lru_cache(maxsize=1)
def _encoding() -> Any:
    import tiktoken

    # Match RecursiveCharacterTextSplitter.from_tiktoken_encoder's default.
    return tiktoken.get_encoding("gpt2")


def warm() -> None:
    """Load the tokenizer ahead of the first upload (its vocab may be fetched)."""
    _encoding()


def _token_length(text: str) -> int:
    return len(_encoding().encode(text))


def split_documents(
    docs: Sequence[Document],
    *,
    strategy: str | None = None,
    chunk_size: int | None = None,
    chunk_overlap: int | None = None,
    min_chunk_chars: int | None = None,
    length_function: Callable[[str], int] | None = None,
    embedding_model: Any | None = None,
) -> list[Document]:
    """Split loaded pages into indexable chunks.

    Everything is injectable for offline tests; production calls this with no
    arguments and reads the strategy and size knobs from settings.
    """
    chosen = (strategy or settings.chunk_strategy or DEFAULT_STRATEGY).lower()
    size = chunk_size if chunk_size is not None else settings.chunk_size
    overlap = (
        chunk_overlap if chunk_overlap is not None else settings.chunk_overlap
    )
    minimum = (
        min_chunk_chars
        if min_chunk_chars is not None
        else settings.min_chunk_chars
    )
    measure = length_function or _token_length

    if chosen not in STRATEGIES:
        logger.warning(
            "unknown RAG_CHUNK_STRATEGY=%r; using %s", chosen, DEFAULT_STRATEGY
        )
        chosen = DEFAULT_STRATEGY

    if chosen == "semantic":
        try:
            chunks = _split_semantic(
                docs,
                chunk_size=size,
                chunk_overlap=overlap,
                min_chunk_chars=minimum,
                length_function=measure,
                embedding_model=embedding_model,
            )
            if chunks:
                return chunks
            logger.warning("semantic chunking produced no chunks; using recursive")
        except Exception as exc:
            logger.warning("semantic chunking failed (%s); using recursive", exc)

    return _split_recursive(
        docs,
        chunk_size=size,
        chunk_overlap=overlap,
        min_chunk_chars=minimum,
    )


def _split_recursive(
    docs: Sequence[Document],
    *,
    chunk_size: int,
    chunk_overlap: int,
    min_chunk_chars: int,
) -> list[Document]:
    _, Splitter = deps.get_indexing_dependencies()
    splitter = Splitter.from_tiktoken_encoder(
        chunk_size=chunk_size,
        chunk_overlap=chunk_overlap,
        add_start_index=True,
        separators=["\n\n", "\n", ". ", " ", ""],
    )
    return [
        chunk
        for chunk in splitter.split_documents(list(docs))
        if len(chunk.page_content.strip()) >= min_chunk_chars
    ]


def _split_semantic(
    docs: Sequence[Document],
    *,
    chunk_size: int,
    chunk_overlap: int,
    min_chunk_chars: int,
    length_function: Callable[[str], int],
    embedding_model: Any | None,
) -> list[Document]:
    model = embedding_model or deps.get_embedding_model()
    chunks: list[Document] = []
    for doc in docs:
        chunks.extend(
            _split_page_semantically(
                doc,
                chunk_size=chunk_size,
                chunk_overlap=chunk_overlap,
                min_chunk_chars=min_chunk_chars,
                length_function=length_function,
                embedding_model=model,
            )
        )
    return chunks


def _split_page_semantically(
    doc: Document,
    *,
    chunk_size: int,
    chunk_overlap: int,
    min_chunk_chars: int,
    length_function: Callable[[str], int],
    embedding_model: Any,
) -> list[Document]:
    source_text = _normalize_newlines(doc.page_content)
    source_index = _CollapsedText.from_text(source_text)
    sentences = _sentences_for_page(doc.page_content)
    if len(sentences) < 3:
        text = _group_text(sentences)
        if not text:
            return []
        group_start = sentences[0].start if sentences else 0
        if length_function(text) <= chunk_size:
            return [
                Document(
                    page_content=text,
                    metadata={**doc.metadata, "start_index": group_start},
                )
            ]
        chunks = _split_recursive(
            [Document(page_content=text, metadata=dict(doc.metadata))],
            chunk_size=chunk_size,
            chunk_overlap=chunk_overlap,
            min_chunk_chars=min_chunk_chars,
        )
        _apply_source_offsets(
            chunks,
            group_text=text,
            group_start=group_start,
            source_index=source_index,
        )
        return chunks

    vectors = embed_batched(
        [sentence.text for sentence in sentences],
        embedding_model,
        settings.embedding_batch_size,
        label="sentence embeddings",
    )
    distances = [
        cosine_distance(vectors[index], vectors[index + 1])
        for index in range(len(vectors) - 1)
    ]
    threshold = max(
        _percentile(distances, settings.chunk_semantic_percentile),
        settings.chunk_semantic_min_distance,
    )
    boundaries = {index for index, value in enumerate(distances) if value >= threshold}

    groups = _group_sentences(sentences, boundaries)
    groups = _merge_small_groups(groups, sentences, distances, min_chunk_chars)

    chunks: list[Document] = []
    for start, end in groups:
        group = sentences[start : end + 1]
        text = _group_text(group)
        if not text:
            continue
        group_start = group[0].start
        metadata = dict(doc.metadata)
        if length_function(text) > chunk_size:
            split = _split_recursive(
                [Document(page_content=text, metadata=metadata)],
                chunk_size=chunk_size,
                chunk_overlap=chunk_overlap,
                min_chunk_chars=0,
            )
            _apply_source_offsets(
                split,
                group_text=text,
                group_start=group_start,
                source_index=source_index,
            )
            chunks.extend(split)
        else:
            chunks.append(
                Document(
                    page_content=text,
                    metadata={**metadata, "start_index": group_start},
                )
            )
    return chunks


def _apply_source_offsets(
    chunks: Sequence[Document],
    *,
    group_text: str,
    group_start: int,
    source_index: _CollapsedText,
) -> None:
    """Rewrite ``start_index`` from group-relative to page/document offsets.

    Recursive splitting reports offsets relative to the semantic group text it
    received. Translate them back through the collapsed whitespace index so
    text-viewer chunk highlighting lands on the right passage.
    """
    group_index = _CollapsedText.from_text(group_text)
    group_position = source_index.position_at(group_start)

    for chunk in chunks:
        relative = chunk.metadata.get("start_index")
        if isinstance(relative, int) and relative >= 0:
            collapsed_position = group_index.position_at(relative)
        else:
            located = group_index.locate(chunk.page_content)
            collapsed_position = (
                group_index.position_at(located[0]) if located is not None else 0
            )
        chunk.metadata = {
            **chunk.metadata,
            "start_index": source_index.offset_at(
                group_position + collapsed_position, group_start
            ),
        }


def _sentences_for_page(text: str) -> list[_Sentence]:
    """Split one page into sentences, keeping paragraph numbers and offsets."""
    normalized = _normalize_newlines(text)
    index = _CollapsedText.from_text(normalized)
    sentences: list[_Sentence] = []
    cursor = 0
    for paragraph_index, paragraph in enumerate(_PARAGRAPH_RE.split(normalized)):
        for segment in _paragraph_segments(paragraph):
            for sentence_text in _split_sentences(segment):
                located = index.locate(sentence_text, cursor)
                if located is not None:
                    start, cursor = located
                else:
                    start = index.offset_at(cursor, len(normalized))
                sentences.append(_Sentence(sentence_text, paragraph_index, start))
    return sentences


def _paragraph_segments(paragraph: str) -> list[str]:
    """Join PDF line-wraps but keep bullet points as separate segments."""
    lines = [line.strip() for line in paragraph.splitlines() if line.strip()]
    segments: list[str] = []
    current: list[str] = []
    for line in lines:
        if _BULLET_LINE_RE.match(line):
            if current:
                segments.append(" ".join(current))
                current = []
            segments.append(line)
        else:
            current.append(line)
    if current:
        segments.append(" ".join(current))
    return segments


def _split_sentences(text: str) -> list[str]:
    protected = _ABBREVIATION_RE.sub(
        lambda match: match.group(0).replace(".", _PROTECTED_DOT), text
    )
    sentences: list[str] = []
    for part in _SENTENCE_BOUNDARY_RE.split(protected):
        sentence = part.replace(_PROTECTED_DOT, ".").strip()
        if not sentence:
            continue
        # A stray fragment ("Pricing" and the like) belongs to the sentence it
        # follows, unless it is the first thing in the segment.
        if sentences and len(sentence) < 15:
            sentences[-1] = f"{sentences[-1]} {sentence}"
        else:
            sentences.append(sentence)
    return sentences


def _percentile(values: Sequence[float], percentile: float) -> float:
    if not values:
        return 0.0
    percentile = max(0.0, min(100.0, percentile))
    ordered = sorted(values)
    position = (len(ordered) - 1) * (percentile / 100)
    lower = math.floor(position)
    upper = math.ceil(position)
    if lower == upper:
        return ordered[int(position)]
    weight = position - lower
    return ordered[lower] * (1 - weight) + ordered[upper] * weight


def _group_sentences(
    sentences: Sequence[_Sentence], boundaries: set[int]
) -> list[tuple[int, int]]:
    groups: list[tuple[int, int]] = []
    start = 0
    for index in range(len(sentences) - 1):
        if index in boundaries:
            groups.append((start, index))
            start = index + 1
    groups.append((start, len(sentences) - 1))
    return groups


def _merge_small_groups(
    groups: list[tuple[int, int]],
    sentences: Sequence[_Sentence],
    distances: Sequence[float],
    min_chunk_chars: int,
) -> list[tuple[int, int]]:
    """Merge fragments instead of dropping them, keeping the tighter boundary."""
    while len(groups) > 1:
        small = next(
            (
                index
                for index, (start, end) in enumerate(groups)
                if len(_group_text(sentences[start : end + 1])) < min_chunk_chars
            ),
            None,
        )
        if small is None:
            break

        if small == 0:
            neighbor = 1
        elif small == len(groups) - 1:
            neighbor = small - 1
        else:
            left_gap = distances[groups[small - 1][1]]
            right_gap = distances[groups[small][1]]
            neighbor = small - 1 if left_gap <= right_gap else small + 1

        lower = min(small, neighbor)
        upper = max(small, neighbor)
        groups[lower : upper + 1] = [
            (groups[lower][0], groups[upper][1])
        ]
    return groups


def _group_text(sentences: Sequence[_Sentence]) -> str:
    parts: list[str] = []
    previous_paragraph: int | None = None
    for sentence in sentences:
        if previous_paragraph is not None:
            separator = "\n\n" if sentence.paragraph != previous_paragraph else " "
            parts.append(separator)
        parts.append(sentence.text)
        previous_paragraph = sentence.paragraph
    return "".join(parts)
