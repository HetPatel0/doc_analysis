from __future__ import annotations

from functools import lru_cache
from typing import TYPE_CHECKING

from app.config import settings

if TYPE_CHECKING:
    from langchain_core.prompts import ChatPromptTemplate
    from langchain_mistralai import ChatMistralAI, MistralAIEmbeddings


@lru_cache
def get_indexing_dependencies() -> tuple[type, type]:
    from langchain_community.document_loaders import PyPDFLoader
    from langchain_text_splitters import RecursiveCharacterTextSplitter

    return PyPDFLoader, RecursiveCharacterTextSplitter


@lru_cache
def get_embedding_model() -> MistralAIEmbeddings:
    import math
    import warnings
    from collections.abc import Iterable

    from langchain_mistralai import MistralAIEmbeddings
    from langchain_mistralai.embeddings import MAX_TOKENS

    class _SafeMistralAIEmbeddings(MistralAIEmbeddings):
        """MistralAIEmbeddings without broken tenacity(0) or 1-char DummyTokenizer.

        ``langchain-mistralai`` 1.2.1 forgets to disable tenacity when
        ``max_retries=0`` (wrapping errors in opaque ``RetryError``), and its
        gated HF tokenizer falls back to ``len(text)`` which slices 16k chars
        (~4 chunks) into sequential HTTP calls. Passing ``None`` disables the
        wrapper so our own transient backoff helper handles retries cleanly.
        """

        def _estimate_tokens(self, text: str) -> int:
            if not text:
                return 0
            try:
                from app.services import chunking

                return len(chunking._encoding().encode(text))
            except Exception:
                # Conservative fallback when tiktoken vocab is unavailable:
                # non-ASCII text (e.g. CJK) may tokenize near 1 char/token.
                ascii_chars = sum(1 for ch in text if ord(ch) < 128)
                if ascii_chars < len(text) * 0.75:
                    return len(text)
                return max(1, math.ceil(len(text) / 3))

        def _get_batches(self, texts: list[str]) -> Iterable[list[str]]:
            batch: list[str] = []
            batch_tokens = 0
            max_items = max(1, settings.embedding_batch_size)
            for text in texts:
                text_tokens = self._estimate_tokens(text)
                if batch and (
                    batch_tokens + text_tokens > MAX_TOKENS or len(batch) >= max_items
                ):
                    yield batch
                    batch = [text]
                    batch_tokens = text_tokens
                else:
                    batch.append(text)
                    batch_tokens += text_tokens
            if batch:
                yield batch

    with warnings.catch_warnings():
        warnings.filterwarnings(
            "ignore",
            message="Could not download mistral tokenizer.*",
            category=UserWarning,
        )
        return _SafeMistralAIEmbeddings(max_retries=None, wait_time=None)


@lru_cache
def get_llm() -> ChatMistralAI:
    from langchain_mistralai import ChatMistralAI

    return ChatMistralAI(model_name=settings.mistral_model, max_retries=0)


@lru_cache
def get_prompt() -> ChatPromptTemplate:
    from langchain_core.prompts import ChatPromptTemplate

    return ChatPromptTemplate.from_messages(
        [
            (
                "system",
                """You are a helpful AI assistant answering questions about a document.

Use only the provided context to answer the question.
Every context block has a source label like [p. 3, chunk 2].
When you answer, include concise citations using those labels.

The context may state a fact using different words than the question. Treat a
paraphrase as present. Before answering, silently identify the sentence that
states the requested fact; if you find one, answer from it.
Only if no sentence supports an answer, say exactly:
"I could not find the answer in the document."
""",
            ),
            (
                "human",
                """Recent conversation:
{history}

Context:
{context}

Question:
{question}
""",
            ),
        ]
    )


@lru_cache
def get_query_rewrite_prompt() -> ChatPromptTemplate:
    from langchain_core.prompts import ChatPromptTemplate

    return ChatPromptTemplate.from_messages(
        [
            (
                "system",
                """Rewrite the user's latest question into a standalone search query
for the document. Use the recent conversation only to resolve references such
as "it", "that", or "and the price?".

Rules:
- Preserve names, numbers and technical terms exactly.
- Do not answer the question and do not add facts.
- Return only the rewritten query on one line, with no quotes or explanation.
""",
            ),
            (
                "human",
                """Recent conversation:
{history}

Latest question:
{question}

Standalone search query:""",
            ),
        ]
    )
