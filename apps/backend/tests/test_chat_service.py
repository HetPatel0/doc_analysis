from __future__ import annotations

import json

import pytest
from app.schemas import ChatRequest
from app.services import chat as chat_service
from app.services import store as rag_store
from langchain_core.documents import Document


class FakeEmbeddings:
    """Deterministic query vector; seeded chunk vectors are chosen to match."""

    def embed_query(self, text):
        return [1.0, 0.0]


def seed(docs: list[Document]) -> None:
    """Store chunks so the first document is the nearest neighbour."""
    vectors = [[1.0, 0.0] if index == 0 else [0.0, 1.0] for index in range(len(docs))]
    rag_store.get_store().replace_chunks("doc", docs, vectors)


@pytest.fixture
def fake_store(monkeypatch):
    monkeypatch.setattr(
        chat_service.deps, "get_embedding_model", lambda: FakeEmbeddings()
    )
    monkeypatch.setattr(
        chat_service.documents, "ensure_document_exists", lambda document_id, **_: None
    )
    return rag_store.get_store()


def test_retrieve_reranks_and_builds_citations(fake_store, monkeypatch):
    seed(
        [
            Document(
                page_content="unrelated",
                metadata={"page_number": 1, "chunk_index": 0},
            ),
            Document(
                page_content="The refund window is 14 days.",
                metadata={"page_number": 3, "chunk_index": 2},
            ),
        ]
    )
    monkeypatch.setattr(chat_service.settings, "retrieval_top_k", 1)

    request = ChatRequest(document_id="doc", message="refund window")
    docs, citations = chat_service.retrieve(request)

    assert len(docs) == 1
    assert docs[0].metadata["page_number"] == 3
    assert citations == [
        {
            "label": "p. 3, chunk 3",
            "page": 3,
            "chunk": 3,
            "snippet": "The refund window is 14 days.",
        }
    ]


def test_retrieve_fetches_hybrid_candidate_pool(fake_store, monkeypatch):
    calls: dict = {}
    original = fake_store.hybrid_search

    def spy(document_id, query_text, query_embedding, k, *, rrf_k=60):
        calls["k"] = k
        calls["query_text"] = query_text
        calls["rrf_k"] = rrf_k
        return original(document_id, query_text, query_embedding, k, rrf_k=rrf_k)

    monkeypatch.setattr(fake_store, "hybrid_search", spy)
    monkeypatch.setattr(chat_service.settings, "hybrid_sql_enabled", True)
    monkeypatch.setattr(chat_service.settings, "retrieval_fetch_k", 7)

    chat_service.retrieve(ChatRequest(document_id="doc", message="hello there"))

    assert calls["k"] >= 20
    assert "hello there" in calls["query_text"]


def test_retrieve_falls_back_to_similarity_search_when_hybrid_disabled(
    fake_store, monkeypatch
):
    calls: dict = {}
    original = fake_store.similarity_search

    def spy(document_id, query_embedding, k):
        calls["k"] = k
        return original(document_id, query_embedding, k)

    monkeypatch.setattr(fake_store, "similarity_search", spy)
    monkeypatch.setattr(chat_service.settings, "hybrid_sql_enabled", False)
    monkeypatch.setattr(chat_service.settings, "retrieval_fetch_k", 7)

    chat_service.retrieve(ChatRequest(document_id="doc", message="hello there"))

    assert calls["k"] >= 20


def test_retrieve_finds_exact_code_outside_dense_top_32(fake_store, monkeypatch):
    docs = [
        Document(
            page_content=f"General policy overview paragraph {i}.",
            metadata={"page_number": 1, "chunk_index": i},
        )
        for i in range(40)
    ]
    docs.append(
        Document(
            page_content="Error code ERR-4029 means the uploaded note exceeded 2 MB.",
            metadata={"page_number": 9, "chunk_index": 40},
        )
    )
    vectors = [[1.0, 0.0] for _ in range(40)] + [[0.0, 1.0]]
    fake_store.replace_chunks("doc", docs, vectors)
    monkeypatch.setattr(chat_service.settings, "hybrid_sql_enabled", True)
    monkeypatch.setattr(chat_service.settings, "retrieval_top_k", 3)

    found, citations = chat_service.retrieve(
        ChatRequest(document_id="doc", message="What does ERR-4029 mean?")
    )

    assert any("ERR-4029" in doc.page_content for doc in found)
    assert found[0].metadata["page_number"] == 9
    assert citations[0]["page"] == 9


def test_prepare_chat_builds_prompt_with_history(fake_store, monkeypatch):
    seed(
        [
            Document(
                page_content="Starter costs 9 USD.",
                metadata={"page_number": 2, "chunk_index": 1},
            )
        ]
    )
    captured = {}

    class FakePrompt:
        def invoke(self, values):
            captured.update(values)
            return {"rendered": values}

    monkeypatch.setattr(chat_service.deps, "get_prompt", lambda: FakePrompt())

    request = ChatRequest(
        document_id="doc",
        message="how much is starter?",
        history=[{"role": "user", "content": "hi"}],
    )
    prompt, sources, citations = chat_service.prepare_chat(request)

    assert prompt["rendered"]["context"].startswith("[p. 2")
    assert "User: hi" in captured["history"]
    assert captured["question"] == "how much is starter?"
    assert sources == ["p. 2, chunk 2"]
    assert citations[0]["page"] == 2


def test_chat_endpoint_returns_answer_with_sources(client, monkeypatch):
    class FakeLLM:
        def invoke(self, prompt):
            return type("Msg", (), {"content": "It costs 9 USD."})()

    monkeypatch.setattr(
        chat_service,
        "prepare_chat",
        lambda request, **_: ("prompt", ["p. 2"], [{"label": "p. 2", "page": 2, "chunk": None}]),
    )
    monkeypatch.setattr(chat_service.deps, "get_llm", lambda: FakeLLM())

    response = client.post(
        "/chat", json={"document_id": "doc", "message": "price?", "history": []}
    )

    body = response.json()
    assert response.status_code == 200
    assert body["answer"] == "It costs 9 USD.\n\nSources: p. 2"
    assert body["citations"][0]["page"] == 2


def test_chat_stream_emits_sources_tokens_and_done(client, monkeypatch):
    class FakeLLM:
        def stream(self, prompt):
            for token in ["Hel", "lo"]:
                yield type("Chunk", (), {"content": token})()

    monkeypatch.setattr(
        chat_service,
        "prepare_chat",
        lambda request, **_: (
            "prompt",
            ["p. 1"],
            [
                {
                    "label": "p. 1",
                    "page": 1,
                    "chunk": None,
                    "snippet": "Hello from page one.",
                }
            ],
        ),
    )
    monkeypatch.setattr(chat_service.deps, "get_llm", lambda: FakeLLM())

    response = client.post(
        "/chat/stream", json={"document_id": "doc", "message": "hi", "history": []}
    )

    assert response.status_code == 200
    events = [
        line.split("event: ", 1)[1]
        for line in response.text.splitlines()
        if line.startswith("event: ")
    ]
    assert events[0] == "sources"
    assert events[-1] == "done"
    assert events.count("token") >= 2
    payloads = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
    assert payloads[0]["citations"][0]["page"] == 1
    assert payloads[0]["citations"][0]["snippet"] == "Hello from page one."
    assert "Sources: p. 1" in "".join(p["token"] for p in payloads if "token" in p)


def test_chat_stream_reports_llm_errors(client, monkeypatch):
    class BrokenLLM:
        def stream(self, prompt):
            raise RuntimeError("quota exceeded")
            yield  # pragma: no cover - keeps this a generator

    monkeypatch.setattr(
        chat_service,
        "prepare_chat",
        lambda request, **_: ("prompt", [], []),
    )
    monkeypatch.setattr(chat_service.deps, "get_llm", lambda: BrokenLLM())

    response = client.post(
        "/chat/stream", json={"document_id": "doc", "message": "hi", "history": []}
    )

    assert "event: error" in response.text
    assert "quota exceeded" in response.text


def test_retrieve_falls_back_to_fts_on_transient_502(fake_store, monkeypatch):
    import httpx

    seed(
        [
            Document(
                page_content="The refund window is 14 days from purchase.",
                metadata={"page_number": 3, "chunk_index": 2},
            ),
            Document(
                page_content="Support hours are Monday to Friday.",
                metadata={"page_number": 4, "chunk_index": 3},
            ),
        ]
    )

    class DownEmbeddings:
        def embed_query(self, text):
            req = httpx.Request("POST", "https://api.mistral.ai/v1/embeddings")
            raise httpx.HTTPStatusError(
                "502 Bad Gateway", request=req, response=httpx.Response(502)
            )

    monkeypatch.setattr(
        chat_service.deps, "get_embedding_model", lambda: DownEmbeddings()
    )
    monkeypatch.setattr(chat_service.settings, "chat_embedding_max_retries", 0)
    monkeypatch.setattr(chat_service.settings, "chat_fts_fallback_enabled", True)
    monkeypatch.setattr(chat_service.settings, "retrieval_top_k", 1)

    docs, citations = chat_service.retrieve(
        ChatRequest(document_id="doc", message="What is the refund window?")
    )

    assert len(docs) == 1
    assert "refund window" in docs[0].page_content.lower()
    assert citations[0]["page"] == 3


def test_retrieve_raises_clear_error_on_502_when_fts_has_no_matches(
    fake_store, monkeypatch
):
    import httpx
    from app.services.errors import UpstreamServiceError

    seed(
        [
            Document(
                page_content="Unrelated filler text.",
                metadata={"page_number": 1, "chunk_index": 0},
            )
        ]
    )

    class DownEmbeddings:
        def embed_query(self, text):
            req = httpx.Request("POST", "https://api.mistral.ai/v1/embeddings")
            raise httpx.HTTPStatusError(
                "502 Bad Gateway", request=req, response=httpx.Response(502)
            )

    monkeypatch.setattr(
        chat_service.deps, "get_embedding_model", lambda: DownEmbeddings()
    )
    monkeypatch.setattr(chat_service.settings, "chat_embedding_max_retries", 0)
    monkeypatch.setattr(chat_service.settings, "chat_fts_fallback_enabled", True)

    with pytest.raises(UpstreamServiceError, match="502"):
        chat_service.retrieve(
            ChatRequest(document_id="doc", message="zzzzqqqqnonexistent")
        )


def test_retrieve_does_not_fall_back_to_fts_on_402(fake_store, monkeypatch):
    import httpx
    from app.services.errors import UpstreamServiceError

    seed(
        [
            Document(
                page_content="The refund window is 14 days.",
                metadata={"page_number": 3, "chunk_index": 2},
            )
        ]
    )

    class BillingErrorEmbeddings:
        def embed_query(self, text):
            req = httpx.Request("POST", "https://api.mistral.ai/v1/embeddings")
            raise httpx.HTTPStatusError(
                "402 Payment Required", request=req, response=httpx.Response(402)
            )

    monkeypatch.setattr(
        chat_service.deps, "get_embedding_model", lambda: BillingErrorEmbeddings()
    )
    monkeypatch.setattr(chat_service.settings, "chat_fts_fallback_enabled", True)

    with pytest.raises(UpstreamServiceError, match="no credits or budget"):
        chat_service.retrieve(
            ChatRequest(document_id="doc", message="refund window")
        )


def test_ensure_document_exists_skips_count_chunks_when_indexed_count_cached(
    monkeypatch,
):
    from app.services import documents

    store = rag_store.get_store()
    store.write_status(
        "ready-doc", file_name="a.pdf", status="ready", chunks_indexed=12
    )
    monkeypatch.setattr(
        store,
        "count_chunks",
        lambda doc_id: pytest.fail("count_chunks should not run when chunks_indexed > 0"),
    )

    documents.ensure_document_exists("ready-doc", store=store)
