from __future__ import annotations

import json
from types import SimpleNamespace

from app.services import documents, insights
from app.services.store import get_store
from langchain_core.documents import Document


class _FakeLLM:
    def __init__(self, handler):
        self._handler = handler
        self.prompts: list[str] = []

    def invoke(self, prompt: str):
        self.prompts.append(prompt)
        return SimpleNamespace(content=self._handler(prompt, len(self.prompts)))


def _make_chunks(pages: list[tuple[int, str]]) -> list[Document]:
    return [
        Document(
            page_content=text,
            metadata={"chunk_index": idx, "page_number": page},
        )
        for idx, (page, text) in enumerate(pages)
    ]


def test_short_document_uses_single_call_with_cited_schema(monkeypatch):
    chunks = _make_chunks(
        [
            (1, "Intro mentions Nimbus latency target is 42 ms."),
            (2, "Appendix confirms Q3 audit passed cleanly."),
        ]
    )
    payload = {
        "summary": "Nimbus hits 42 ms latency and passed Q3 audit.",
        "key_points": [
            {"text": "Latency target is 42 ms.", "page": 1, "chunk": 1},
            {"text": "Q3 audit passed.", "page": 2, "chunk": 2},
        ],
        "action_items": [
            {"text": "Archive Q3 audit report.", "page": 2, "chunk": 2}
        ],
        "quiz": [
            {
                "question": "What is the latency target?",
                "answer": "42 ms.",
                "page": 1,
                "chunk": 1,
            }
        ],
    }
    llm = _FakeLLM(lambda prompt, _: json.dumps(payload))
    monkeypatch.setattr(insights.deps, "get_llm", lambda: llm)

    result = insights.generate_insights(chunks)

    assert len(llm.prompts) == 1
    assert "[p. 1, chunk 1]" in llm.prompts[0]
    assert "[p. 2, chunk 2]" in llm.prompts[0]
    assert result["insights_coverage"] == 1.0
    assert result["key_points"][0] == {
        "text": "Latency target is 42 ms.",
        "page": 1,
        "chunk": 1,
    }
    assert result["action_items"][0]["page"] == 2
    assert result["quiz"][0]["page"] == 1


def test_long_40_page_document_runs_map_reduce_across_all_sections(monkeypatch):
    pages: list[tuple[int, str]] = []
    for page in range(1, 41):
        if page == 1:
            body = "BEGINNING_FACT: Alpha protocol launched in 2021. " + ("a " * 250)
        elif page == 20:
            body = "MIDDLE_FACT: Beta throughput reached 8400 rps. " + ("b " * 250)
        elif page == 40:
            body = "FINAL_FACT: Gamma deprecation is scheduled for 2029. " + ("c " * 250)
        else:
            body = f"Page {page} filler content. " + ("x " * 250)
        pages.append((page, body))

    chunks = _make_chunks(pages)

    def handler(prompt: str, _call: int) -> str:
        if "You are summarizing section" in prompt:
            bullets = []
            if "BEGINNING_FACT" in prompt:
                bullets.append("- Alpha protocol launched in 2021 [p. 1, chunk 1]")
            if "MIDDLE_FACT" in prompt:
                bullets.append("- Beta throughput reached 8400 rps [p. 20, chunk 20]")
            if "FINAL_FACT" in prompt:
                bullets.append("- Gamma deprecation scheduled for 2029 [p. 40, chunk 40]")
            if not bullets:
                bullets.append("- Supporting section details [p. 5, chunk 5]")
            return "\n".join(bullets)

        assert "BEGINNING_FACT" not in prompt  # digests only, not raw text
        assert "Alpha protocol launched in 2021" in prompt
        assert "Beta throughput reached 8400 rps" in prompt
        assert "Gamma deprecation scheduled for 2029" in prompt
        return json.dumps(
            {
                "summary": (
                    "Alpha launched in 2021, Beta reached 8400 rps, and Gamma "
                    "deprecates in 2029."
                ),
                "key_points": [
                    {"text": "Alpha launched in 2021.", "page": 1, "chunk": 1},
                    {"text": "Beta hit 8400 rps.", "page": 20, "chunk": 20},
                    {"text": "Gamma deprecates in 2029.", "page": 40, "chunk": 40},
                ],
                "action_items": [],
                "quiz": [
                    {
                        "question": "When does Gamma deprecate?",
                        "answer": "2029.",
                        "page": 40,
                        "chunk": 40,
                    }
                ],
            }
        )

    llm = _FakeLLM(handler)
    monkeypatch.setattr(insights.deps, "get_llm", lambda: llm)

    result = insights.generate_insights(chunks)

    assert len(llm.prompts) >= 3  # >= 2 map calls + 1 reduce call
    assert result["insights_coverage"] == 1.0
    assert "Alpha" in result["summary"]
    assert "Beta" in result["summary"]
    assert "Gamma" in result["summary"]
    assert [kp["page"] for kp in result["key_points"]] == [1, 20, 40]


def test_huge_document_strides_windows_and_reports_partial_coverage():
    entries = [(f"[p. {i + 1}, chunk {i + 1}]\n" + ("z" * 9_500), 9_500) for i in range(30)]
    windows, coverage = insights._build_windows(entries)

    assert len(windows) == insights.MAX_WINDOWS
    assert "[p. 1, chunk 1]" in windows[0][0]
    assert "[p. 30, chunk 30]" in windows[-1][0]
    assert 0.6 <= coverage < 1.0


def test_map_reduce_tolerates_partial_map_failure(monkeypatch):
    chunks = _make_chunks(
        [
            (1, "FIRST_OK " + ("a" * 9_000)),
            (2, "SECOND_FAIL " + ("b" * 9_000)),
        ]
    )

    def handler(prompt: str, _call: int) -> str:
        if "You are summarizing section" in prompt:
            if "SECOND_FAIL" in prompt:
                raise RuntimeError("429 rate limited")
            return "- First section succeeded [p. 1, chunk 1]"
        return json.dumps(
            {
                "summary": "Partial summary from first section.",
                "key_points": [{"text": "First ok.", "page": 1, "chunk": 1}],
                "action_items": [],
                "quiz": [],
            }
        )

    llm = _FakeLLM(handler)
    monkeypatch.setattr(insights.deps, "get_llm", lambda: llm)

    result = insights.generate_insights(chunks)

    assert result["summary"] == "Partial summary from first section."
    assert 0.0 < result["insights_coverage"] < 1.0


def test_map_reduce_returns_empty_when_all_map_calls_fail(monkeypatch):
    chunks = _make_chunks([(1, "a" * 9_000), (2, "b" * 9_000)])

    def boom(_prompt: str, _call: int) -> str:
        raise RuntimeError("upstream down")

    monkeypatch.setattr(insights.deps, "get_llm", lambda: _FakeLLM(boom))

    assert insights.generate_insights(chunks) == insights.EMPTY_INSIGHTS


def test_cited_item_and_quiz_parsers_handle_legacy_strings_and_invalid_coords():
    items = insights._cited_items(
        [
            "Plain legacy bullet [p. 4, chunk 9]",
            {"text": "Structured bullet", "page": "7", "chunk": True},
            {"text": "Bad coords", "page": -2, "chunk": 0},
            {"text": "   "},
        ]
    )
    assert items == [
        {"text": "Plain legacy bullet [p. 4, chunk 9]", "page": 4, "chunk": 9},
        {"text": "Structured bullet", "page": 7, "chunk": None},
        {"text": "Bad coords", "page": None, "chunk": None},
    ]

    quiz = insights._quiz(
        [
            {"question": "Q1?", "answer": "See p. 3, chunk 6."},
            {"question": "Q2?", "answer": "A2", "page": 5, "chunk": 12},
            {"question": "", "answer": "ignored"},
        ]
    )
    assert quiz == [
        {"question": "Q1?", "answer": "See p. 3, chunk 6.", "page": 3, "chunk": 6},
        {"question": "Q2?", "answer": "A2", "page": 5, "chunk": 12},
    ]


def test_regenerate_insights_endpoint_runs_from_stored_chunks(client, monkeypatch):
    store = get_store()
    store.write_status(
        "doc-regen",
        file_name="paper.pdf",
        status="ready",
        chunks_indexed=2,
        insights_status="unavailable",
    )
    store.replace_chunks(
        "doc-regen",
        _make_chunks(
            [
                (1, "Opening finding about solar yield."),
                (12, "Closing recommendation to adopt bifacial panels."),
            ]
        ),
        [[1.0, 0.0], [0.0, 1.0]],
    )

    monkeypatch.setattr(
        documents.insights,
        "generate_insights",
        lambda chunks: {
            "summary": f"Regenerated from {len(chunks)} stored chunks.",
            "key_points": [
                {"text": "Adopt bifacial panels.", "page": 12, "chunk": 2}
            ],
            "action_items": [],
            "quiz": [],
            "insights_coverage": 1.0,
        },
    )

    response = client.post("/documents/doc-regen/insights/regenerate")
    assert response.status_code == 200

    status = client.get("/documents/doc-regen").json()
    assert status["insights_status"] == "ready"
    assert status["summary"] == "Regenerated from 2 stored chunks."
    assert status["insights_coverage"] == 1.0
    assert status["key_points"] == [
        {"text": "Adopt bifacial panels.", "page": 12, "chunk": 2}
    ]


def test_regenerate_insights_rejects_indexing_or_missing_documents(client):
    store = get_store()
    store.write_status(
        "doc-busy",
        file_name="busy.pdf",
        status="indexing",
    )
    assert client.post("/documents/doc-busy/insights/regenerate").status_code == 409
    assert client.post("/documents/does-not-exist/insights/regenerate").status_code == 404


def test_regenerate_insights_does_not_resurrect_deleted_document(monkeypatch):
    store = get_store()
    store.write_status(
        "doc-gone",
        file_name="gone.pdf",
        status="ready",
        chunks_indexed=1,
        insights_status="pending",
    )
    store.replace_chunks(
        "doc-gone",
        _make_chunks([(1, "Transient content.")]),
        [[1.0, 0.0]],
    )

    def delete_during_generate(_chunks):
        store.delete_document("doc-gone")
        return {
            "summary": "Should not save.",
            "key_points": [],
            "action_items": [],
            "quiz": [],
            "insights_coverage": 1.0,
        }

    monkeypatch.setattr(
        documents.insights, "generate_insights", delete_during_generate
    )

    documents.regenerate_insights("doc-gone", store=store)
    assert store.read_status("doc-gone") is None
