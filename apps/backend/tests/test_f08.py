from __future__ import annotations

from types import SimpleNamespace

import pytest
from app import dependencies as deps
from app.config import settings
from app.schemas import ChatRequest
from app.services import chat, insights
from app.services.store import MemoryStore
from langchain_core.documents import Document


class _FakeEmbedder:
    def embed_query(self, text: str) -> list[float]:
        return [1.0, 0.0]


class _FakeChunk:
    def __init__(self, content: str) -> None:
        self.content = content


class _FakeLLM:
    def __init__(self, reply: str, followups_reply: str = "", fail_invoke: bool = False):
        self.reply = reply
        self.followups_reply = followups_reply
        self.fail_invoke = fail_invoke
        self.prompts: list[str] = []

    def stream(self, prompt: object) -> list[_FakeChunk]:
        self.prompts.append(str(prompt))
        return [_FakeChunk(self.reply)]

    def invoke(self, prompt: object) -> SimpleNamespace:
        self.prompts.append(str(prompt))
        if self.fail_invoke:
            raise RuntimeError("boom")
        return SimpleNamespace(content=self.followups_reply)


def _seed_store() -> MemoryStore:
    store = MemoryStore()
    store.write_status(
        "doc-1",
        file_name="sample.pdf",
        status="ready",
        chunks_indexed=1,
    )
    store.replace_chunks(
        "doc-1",
        [Document(page_content="Acme revenue grew 14% in 2024.", metadata={"page": 0})],
        [[1.0, 0.0]],
    )
    return store


def test_answer_mode_directives_preserve_grounding_and_refusal() -> None:
    balanced_text = str(
        deps.get_prompt("balanced").invoke(
            {"context": "ctx", "history": "", "question": "q?"}
        )
    )
    for mode in ("balanced", "concise", "deep", "tutor", "quote_only", "eli5"):
        rendered = str(
            deps.get_prompt(mode).invoke(
                {"context": "ctx", "history": "", "question": "q?"}
            )
        )
        assert "I could not find the answer in the document." in rendered
        assert "source label" in rendered.lower()
        if mode != "balanced":
            assert rendered != balanced_text


def test_stream_chat_emits_followups_after_done(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "followups_enabled", True)
    store = _seed_store()
    llm = _FakeLLM(
        reply="Acme revenue grew 14% in 2024 [p. 1, chunk 1].",
        followups_reply="- What drove the 14% growth?\n2. What was 2023 revenue?\n\"Any regional breakdown?\"\n4. Extra question?",
    )
    events = list(
        chat.stream_chat(
            ChatRequest(document_id="doc-1", message="How much did revenue grow?", mode="concise"),
            llm=llm,
            store=store,
            embedding_model=_FakeEmbedder(),
        )
    )
    names = [name for name, _ in events]
    assert "done" in names
    assert names[-1] == "followups"
    assert names.index("done") < names.index("followups")
    assert events[-1][1]["questions"] == [
        "What drove the 14% growth?",
        "What was 2023 revenue?",
        "Any regional breakdown?",
    ]


def test_stream_chat_suppresses_followups_on_refusal_and_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "followups_enabled", True)
    store = _seed_store()

    refusal_llm = _FakeLLM(
        reply="I could not find the answer in the document.",
        followups_reply="Should never be emitted?",
    )
    refusal_events = list(
        chat.stream_chat(
            ChatRequest(document_id="doc-1", message="Unknown topic?"),
            llm=refusal_llm,
            store=store,
            embedding_model=_FakeEmbedder(),
        )
    )
    assert all(name != "followups" for name, _ in refusal_events)

    failing_llm = _FakeLLM(
        reply="Acme revenue grew 14% in 2024 [p. 1, chunk 1].",
        fail_invoke=True,
    )
    fail_events = list(
        chat.stream_chat(
            ChatRequest(document_id="doc-1", message="Growth?"),
            llm=failing_llm,
            store=store,
            embedding_model=_FakeEmbedder(),
        )
    )
    names = [name for name, _ in fail_events]
    assert names[-1] == "done"
    assert "error" not in names


def test_suggested_questions_parsed_and_deduplicated() -> None:
    raw = """{
      "summary": "A concise summary.",
      "key_points": [{"text": "Point one", "page": 1, "chunk": 1}],
      "action_items": [],
      "quiz": [],
      "suggested_questions": [
        "1. What drove Q4 revenue?",
        "what drove q4 revenue?",
        "- Who owns the roadmap?",
        "What risks are listed?",
        "Ignored fourth question?"
      ]
    }"""
    parsed = insights._parse_insights_payload(raw, coverage=1.0)
    assert parsed["suggested_questions"] == [
        "What drove Q4 revenue?",
        "Who owns the roadmap?",
        "What risks are listed?",
    ]
