"""Shared low-level primitives used across backend services."""

from __future__ import annotations

import math
from collections.abc import Sequence
from datetime import UTC, datetime
from typing import Any


def ensure_utc(dt: datetime) -> datetime:
    """Attach UTC tzinfo when a timestamp from storage is naive."""
    return dt.replace(tzinfo=UTC) if dt.tzinfo is None else dt


def cosine_similarity(left: Sequence[float], right: Sequence[float]) -> float:
    """Return cosine similarity in [-1.0, 1.0]; 0.0 when either norm is zero."""
    dot = 0.0
    left_norm = 0.0
    right_norm = 0.0
    for a, b in zip(left, right, strict=True):
        dot += a * b
        left_norm += a * a
        right_norm += b * b
    if left_norm <= 0.0 or right_norm <= 0.0:
        return 0.0
    similarity = dot / math.sqrt(left_norm * right_norm)
    return max(-1.0, min(1.0, similarity))


def cosine_distance(left: Sequence[float], right: Sequence[float]) -> float:
    """Return cosine distance in [0.0, 2.0]; 1.0 when either norm is zero."""
    dot = 0.0
    left_norm = 0.0
    right_norm = 0.0
    for a, b in zip(left, right, strict=True):
        dot += a * b
        left_norm += a * a
        right_norm += b * b
    if left_norm <= 0.0 or right_norm <= 0.0:
        return 1.0
    similarity = dot / math.sqrt(left_norm * right_norm)
    return 1.0 - max(-1.0, min(1.0, similarity))


def embed_batched(
    texts: list[str],
    embedding_model: Any,
    batch_size: int,
    *,
    label: str = "embeddings",
    max_retries: int = 0,
    retry_base_delay: float = 1.0,
) -> list[list[float]]:
    """Embed ``texts`` in bounded batches and verify output cardinality."""
    from app.services import upstream

    step = max(1, batch_size)
    vectors: list[list[float]] = []
    for start in range(0, len(texts), step):
        batch = texts[start : start + step]
        if max_retries > 0:
            batch_vectors = upstream.call_with_transient_retry(
                lambda b=batch: embedding_model.embed_documents(b),
                max_retries=max_retries,
                base_delay=retry_base_delay,
                label=label,
            )
        else:
            batch_vectors = embedding_model.embed_documents(batch)
        vectors.extend(batch_vectors)
    if len(vectors) != len(texts):
        raise ValueError(
            f"expected {len(texts)} {label}, the provider returned {len(vectors)}"
        )
    return vectors


def decode_text_bytes(
    data: bytes,
    *,
    charset_hint: str | None = None,
    allow_utf16: bool = True,
) -> str:
    """Decode text bytes with BOM/UTF-8/optional-charset/latin-1 fallback."""
    if allow_utf16 and data.startswith((b"\xff\xfe", b"\xfe\xff")):
        return data.decode("utf-16")
    if data.startswith(b"\xef\xbb\xbf"):
        return data.decode("utf-8-sig")
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        pass

    if charset_hint and charset_hint.lower() not in {"iso-8859-1", "latin-1"}:
        try:
            return data.decode(charset_hint)
        except (UnicodeDecodeError, LookupError):
            pass

    if allow_utf16:
        try:
            return data.decode("utf-16")
        except UnicodeDecodeError:
            pass

    return data.decode("latin-1")
