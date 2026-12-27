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


ANSWER_MODE_DIRECTIVES: dict[str, str] = {
    "balanced": "",
    "concise": (
        "\nStyle: Keep your answer concise — at most 4 short sentences or tight "
        "bullets, with a citation for each claim."
    ),
    "deep": (
        "\nStyle: Provide a thorough breakdown with clear Markdown headings, "
        "nuance, edge cases, and exact figures or terms from the context."
    ),
    "tutor": (
        "\nStyle: Act as a supportive Socratic tutor. Guide the reader toward "
        "the answer with brief hints and 1-2 probing questions grounded in the "
        "context rather than giving away the entire solution immediately, "
        "unless they explicitly ask for the full answer."
    ),
    "quote_only": (
        "\nStyle: Answer strictly using verbatim quoted excerpts from the "
        "context, each immediately followed by its source label like "
        "[p. 3, chunk 2]. Do not paraphrase or add outside commentary."
    ),
    "eli5": (
        "\nStyle: Explain in simple, plain language using relatable analogies, "
        "while staying strictly accurate to the facts in the context."
    ),
}

_BASE_SYSTEM_PROMPT = """You are a helpful AI assistant answering questions about a document.

Use only the provided context to answer the question.
Every context block has a source label like [p. 3, chunk 2].
When you answer, include concise citations using those labels.

The context may state a fact using different words than the question. Treat a
paraphrase as present. Before answering, silently identify the sentence that
states the requested fact; if you find one, answer from it.
Only if no sentence supports an answer, say exactly:
"I could not find the answer in the document."
"""


@lru_cache
def get_prompt(mode: str = "balanced") -> ChatPromptTemplate:
    from langchain_core.prompts import ChatPromptTemplate

    directive = ANSWER_MODE_DIRECTIVES.get(mode, "")
    system_prompt = f"{_BASE_SYSTEM_PROMPT}{directive}"

    return ChatPromptTemplate.from_messages(
        [
            ("system", system_prompt),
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
def get_followups_prompt() -> ChatPromptTemplate:
    from langchain_core.prompts import ChatPromptTemplate

    return ChatPromptTemplate.from_messages(
        [
            (
                "system",
                """Suggest 2 or 3 short, specific follow-up questions the reader
could ask next about this document, based on the answer and context.

Rules:
- Each question must be answerable from the provided context.
- Keep each question under 12 words.
- Return ONLY the questions, one per line, with no numbering, bullets, or quotes.
""",
            ),
            (
                "human",
                """Question: {question}

Answer: {answer}

Context excerpt:
{context}

Follow-up questions:""",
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
