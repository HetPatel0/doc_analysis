from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field

AnswerMode = Literal["balanced", "concise", "deep", "tutor", "quote_only", "eli5"]


class ChatRequest(BaseModel):
    document_id: str
    message: str
    history: list[dict[str, str]] = Field(default_factory=list)
    mode: AnswerMode = "balanced"


class Citation(BaseModel):
    label: str
    page: int | None = None
    chunk: int | None = None
    snippet: str | None = None
    source_document_id: str | None = None


class ChatResponse(BaseModel):
    answer: str
    sources: list[str] = Field(default_factory=list)
    citations: list[Citation] = Field(default_factory=list)


class InsightItem(BaseModel):
    text: str
    page: int | None = None
    chunk: int | None = None


class QuizQuestion(BaseModel):
    question: str
    answer: str
    page: int | None = None
    chunk: int | None = None


class UrlImportRequest(BaseModel):
    url: str = Field(min_length=1, max_length=2048)


class DocumentStatusResponse(BaseModel):
    document_id: str
    file_name: str
    status: str
    # pdf | docx | txt | md | url
    source_kind: str = "pdf"
    mime_type: str = "application/pdf"
    chunks_indexed: int | None = None
    error: str | None = None
    summary: str | None = None
    key_points: list[InsightItem | str] = Field(default_factory=list)
    action_items: list[InsightItem | str] = Field(default_factory=list)
    quiz: list[QuizQuestion] = Field(default_factory=list)
    suggested_questions: list[str] = Field(default_factory=list)
    insights_coverage: float | None = None
    ocr_used: bool = False
    ocr_provider: str | None = None
    # pending -> insights are still being generated; ready/unavailable -> done.
    insights_status: str = "pending"
    index_attempts: int = 0
    updated_at: datetime | None = None
    # True when queued/indexing has not moved for BOOKIFY_INDEX_STALE_SECONDS.
    stalled: bool = False
