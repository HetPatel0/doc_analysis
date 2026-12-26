from __future__ import annotations

from typing import ClassVar

from app.services import documents, insights, ocr
from app.services.store import get_store
from langchain_core.documents import Document


class FakeSplitter:
    """Deterministic stand-in for the tiktoken splitter (no network needed)."""

    window = 300

    def __init__(self, **kwargs):
        self.kwargs = kwargs

    @classmethod
    def from_tiktoken_encoder(cls, **kwargs):
        return cls(**kwargs)

    def split_documents(self, docs):
        chunks = []
        for source in docs:
            text = source.page_content
            for start in range(0, len(text), self.window):
                part = text[start : start + self.window]
                if len(part.strip()) >= 80:
                    chunks.append(
                        Document(page_content=part, metadata=dict(source.metadata))
                    )
        return chunks


class FakeEmbeddings:
    """Deterministic 2-d embeddings; the memory store never checks dimensions."""

    embedded_batches: ClassVar[list[list[str]]] = []

    def embed_documents(self, texts):
        type(self).embedded_batches.append(list(texts))
        return [[float(len(text)), float(index)] for index, text in enumerate(texts)]


def install_fake_indexing(monkeypatch, pages: list[str], *, loader_error=None):
    class Loader:
        def __init__(self, path):
            self.path = path

        def load(self):
            if loader_error:
                raise loader_error
            return [
                Document(page_content=text, metadata={"page": index})
                for index, text in enumerate(pages)
            ]

    FakeEmbeddings.embedded_batches = []
    monkeypatch.setattr(
        documents.deps,
        "get_indexing_dependencies",
        lambda: (Loader, FakeSplitter),
    )
    monkeypatch.setattr(
        documents.deps, "get_embedding_model", lambda: FakeEmbeddings()
    )
    monkeypatch.setattr(
        documents.insights,
        "generate_insights",
        lambda chunks: dict(insights.EMPTY_INSIGHTS),
    )


def status(document_id: str) -> dict:
    return get_store().read_status(document_id)


def chunks(document_id: str) -> list[Document]:
    return [doc for doc, _ in get_store().chunks[document_id]]


def test_text_pdf_indexes_and_records_metadata(monkeypatch, tmp_path):
    pages = ["A" * 400, "B" * 400]
    install_fake_indexing(monkeypatch, pages)
    ocr_calls: list = []
    monkeypatch.setattr(documents.ocr, "ocr_pdf", lambda *a: ocr_calls.append(a))

    upload = tmp_path / "doc-1.pdf"
    upload.write_bytes(b"%PDF-1.4")
    documents.index_pdf("doc1", "doc.pdf", upload)

    result = status("doc1")
    assert result["status"] == "ready"
    assert result["ocr_used"] is False
    assert result["ocr_provider"] is None
    assert ocr_calls == []

    indexed = chunks("doc1")
    assert result["chunks_indexed"] == len(indexed)
    assert indexed[0].metadata["document_id"] == "doc1"
    assert indexed[0].metadata["file_name"] == "doc.pdf"
    assert [c.metadata["chunk_index"] for c in indexed] == list(range(len(indexed)))
    assert [c.metadata["page_number"] for c in indexed] == [1, 1, 2, 2]
    assert indexed[0].metadata["source_label"] == "p. 1, chunk 1"
    assert get_store().count_chunks("doc1") == len(indexed)


def test_scanned_pdf_falls_back_to_ocr(monkeypatch, tmp_path):
    install_fake_indexing(monkeypatch, ["", ""])
    ocr_docs = [
        Document(
            page_content="scanned text " * 20,
            metadata={"page": 0, "page_number": 1, "ocr": True, "ocr_provider": "tesseract"},
        )
    ]
    monkeypatch.setattr(
        documents.ocr,
        "ocr_pdf",
        lambda path, name: ocr.OcrResult(documents=ocr_docs, provider="tesseract"),
    )

    upload = tmp_path / "scan.pdf"
    upload.write_bytes(b"%PDF-1.4")
    documents.index_pdf("doc2", "scan.pdf", upload)

    result = status("doc2")
    assert result["status"] == "ready"
    assert result["ocr_used"] is True
    assert result["ocr_provider"] == "tesseract"
    assert result["chunks_indexed"] >= 1
    assert chunks("doc2")[0].metadata["page_number"] == 1


def test_ocr_text_is_ignored_when_thinner_than_text_layer(monkeypatch, tmp_path):
    # 3 pages, 250 chars total -> below the 100 chars/page threshold.
    install_fake_indexing(monkeypatch, ["C" * 250, "", ""])
    monkeypatch.setattr(
        documents.ocr,
        "ocr_pdf",
        lambda path, name: ocr.OcrResult(
            documents=[Document(page_content="tiny", metadata={})], provider="mistral"
        ),
    )

    upload = tmp_path / "sparse.pdf"
    upload.write_bytes(b"%PDF-1.4")
    documents.index_pdf("doc3", "sparse.pdf", upload)

    result = status("doc3")
    assert result["status"] == "ready"
    assert result["ocr_used"] is False
    assert chunks("doc3")[0].page_content.startswith("CCC")


def test_ocr_unavailable_marks_document_failed(monkeypatch, tmp_path):
    install_fake_indexing(monkeypatch, [""])

    def boom(path, name):
        raise ocr.OcrUnavailable("This PDF looks like a scan, but OCR is disabled")

    monkeypatch.setattr(documents.ocr, "ocr_pdf", boom)

    upload = tmp_path / "scan2.pdf"
    upload.write_bytes(b"%PDF-1.4")
    documents.index_pdf("doc4", "scan2.pdf", upload)

    result = status("doc4")
    assert result["status"] == "failed"
    assert "OCR" in result["error"]


def test_loader_error_still_tries_ocr(monkeypatch, tmp_path):
    install_fake_indexing(monkeypatch, [], loader_error=ValueError("cannot parse"))
    monkeypatch.setattr(
        documents.ocr,
        "ocr_pdf",
        lambda path, name: ocr.OcrResult(
            documents=[
                Document(
                    page_content="recovered text " * 30,
                    metadata={"page": 0, "page_number": 1, "ocr": True},
                )
            ],
            provider="mistral",
        ),
    )

    upload = tmp_path / "weird.pdf"
    upload.write_bytes(b"%PDF-1.4")
    documents.index_pdf("doc5", "weird.pdf", upload)

    result = status("doc5")
    assert result["status"] == "ready"
    assert result["ocr_used"] is True


def test_empty_pdf_with_ocr_off_fails_with_readable_pages_error(monkeypatch, tmp_path):
    from app.config import settings

    install_fake_indexing(monkeypatch, [""])
    monkeypatch.setattr(settings, "ocr_provider", "off")

    upload = tmp_path / "empty.pdf"
    upload.write_bytes(b"%PDF-1.4")
    documents.index_pdf("doc6", "empty.pdf", upload)

    result = status("doc6")
    assert result["status"] == "failed"
    assert "readable pages" in result["error"]


def test_insights_failure_keeps_document_ready(monkeypatch, tmp_path):
    from app.config import settings

    install_fake_indexing(monkeypatch, ["x" * 400])

    def boom(chunks):
        raise RuntimeError("llm down")

    monkeypatch.setattr(documents.insights, "generate_insights", boom)
    monkeypatch.setattr(settings, "ocr_provider", "off")

    upload = tmp_path / "ok.pdf"
    upload.write_bytes(b"%PDF-1.4")
    documents.index_pdf("doc7", "ok.pdf", upload)

    result = status("doc7")
    assert result["status"] == "ready"
    assert result["file_name"] == "ok.pdf"
    assert result["chunks_indexed"] > 0
    assert result["summary"] is None
    assert result["insights_status"] == "unavailable"


def test_ready_is_written_before_insights(monkeypatch, tmp_path):
    install_fake_indexing(monkeypatch, ["x" * 400])
    writes: list[str] = []
    original_write = documents.write_document_status
    original_insights = documents.insights.generate_insights

    def spy_write(document_id, **kwargs):
        writes.append(kwargs.get("status", ""))
        return original_write(document_id, **kwargs)

    def spy_insights(chunks):
        assert "ready" in writes, "chat must be enabled before insights run"
        return original_insights(chunks)

    monkeypatch.setattr(documents, "write_document_status", spy_write)
    monkeypatch.setattr(documents.insights, "generate_insights", spy_insights)

    upload = tmp_path / "fast.pdf"
    upload.write_bytes(b"%PDF-1.4")
    documents.index_pdf("doc-fast", "fast.pdf", upload)

    assert status("doc-fast")["status"] == "ready"
    assert writes[:2] == ["indexing", "ready"]


def test_insights_are_patched_in_after_ready(monkeypatch, tmp_path):
    install_fake_indexing(monkeypatch, ["x" * 400])
    writes: list[str] = []
    original_write = documents.write_document_status

    def spy_write(document_id, **kwargs):
        writes.append(kwargs.get("status", ""))
        return original_write(document_id, **kwargs)

    monkeypatch.setattr(documents, "write_document_status", spy_write)
    monkeypatch.setattr(
        documents.insights,
        "generate_insights",
        lambda chunks: {
            "summary": "A short summary.",
            "key_points": ["one point"],
            "action_items": [],
            "quiz": [],
        },
    )

    upload = tmp_path / "insights.pdf"
    upload.write_bytes(b"%PDF-1.4")
    documents.index_pdf("doc-insights", "insights.pdf", upload)

    result = status("doc-insights")
    assert result["status"] == "ready"
    assert result["summary"] == "A short summary."
    assert result["key_points"] == ["one point"]
    assert result["insights_status"] == "ready"
    assert writes == ["indexing", "ready", "ready"]


def test_delete_during_enrichment_does_not_resurrect(monkeypatch, tmp_path):
    install_fake_indexing(monkeypatch, ["x" * 400])

    def delete_then_enrich(chunks):
        get_store().delete_document("doc-vanished")
        return {"summary": "too late", "key_points": [], "action_items": [], "quiz": []}

    monkeypatch.setattr(documents.insights, "generate_insights", delete_then_enrich)

    upload = tmp_path / "gone.pdf"
    upload.write_bytes(b"%PDF-1.4")
    documents.index_pdf("doc-vanished", "gone.pdf", upload)

    assert status("doc-vanished") is None
    assert get_store().count_chunks("doc-vanished") == 0


def test_deleted_document_is_not_reindexed(monkeypatch, tmp_path):
    install_fake_indexing(monkeypatch, ["x" * 400])
    documents._remember_deleted("doc-deleted")

    upload = tmp_path / "gone.pdf"
    upload.write_bytes(b"%PDF-1.4")
    documents.index_pdf("doc-deleted", "gone.pdf", upload)

    assert status("doc-deleted") is None
    assert get_store().count_chunks("doc-deleted") == 0


def test_large_page_is_split_into_multiple_chunks(monkeypatch, tmp_path):
    install_fake_indexing(monkeypatch, ["A" * 900])
    upload = tmp_path / "long.pdf"
    upload.write_bytes(b"%PDF-1.4")
    documents.index_pdf("doc8", "long.pdf", upload)

    assert status("doc8")["chunks_indexed"] > 1


def test_chunks_are_embedded_in_batches(monkeypatch, tmp_path):
    from app.config import settings

    install_fake_indexing(monkeypatch, ["A" * 900])
    monkeypatch.setattr(settings, "embedding_batch_size", 1)

    upload = tmp_path / "batch.pdf"
    upload.write_bytes(b"%PDF-1.4")
    documents.index_pdf("doc9", "batch.pdf", upload)

    embedded = sum(len(batch) for batch in FakeEmbeddings.embedded_batches)
    assert len(FakeEmbeddings.embedded_batches) > 1
    assert all(len(batch) == 1 for batch in FakeEmbeddings.embedded_batches)
    assert get_store().count_chunks("doc9") == embedded


def test_text_documents_do_not_run_ocr(monkeypatch, tmp_path):
    """A short text file must never fall into the scanned-PDF OCR path."""
    install_fake_indexing(monkeypatch, [])
    monkeypatch.setattr(
        documents.loaders,
        "load_document",
        lambda path, kind: ([Document(page_content="A" * 400, metadata={})], 1),
    )
    ocr_calls: list = []
    monkeypatch.setattr(documents.ocr, "ocr_pdf", lambda *a: ocr_calls.append(a))

    upload = tmp_path / "notes.txt"
    upload.write_text("A" * 400, encoding="utf-8")
    documents.index_document(
        "doc-txt", "notes.txt", upload, "txt", "text/plain; charset=utf-8"
    )

    result = status("doc-txt")
    assert result["status"] == "ready"
    assert result["source_kind"] == "txt"
    assert result["mime_type"].startswith("text/plain")
    assert result["ocr_used"] is False
    assert ocr_calls == []

    indexed = chunks("doc-txt")
    assert indexed[0].metadata["page_number"] is None
    assert indexed[0].metadata["source_label"] == "chunk 1"


def test_semantic_chunking_indexes_with_metadata(monkeypatch, tmp_path):
    from app.config import settings

    sentences = (
        "The Starter plan costs 9 USD per month. "
        "It includes 5 gigabytes of storage. "
        "The Team plan costs 29 USD per user. "
        "Refunds are issued within 14 days. "
        "Refund requests need an order number. "
        "Refunds return to the original card."
    )
    install_fake_indexing(monkeypatch, [sentences])
    monkeypatch.setattr(settings, "chunk_strategy", "semantic")

    upload = tmp_path / "semantic.pdf"
    upload.write_bytes(b"%PDF-1.4")
    documents.index_pdf("doc10", "semantic.pdf", upload)

    result = status("doc10")
    assert result["status"] == "ready"
    indexed = chunks("doc10")
    assert indexed
    assert result["chunks_indexed"] == len(indexed)
    assert all(chunk.metadata["document_id"] == "doc10" for chunk in indexed)
    assert {chunk.metadata["page_number"] for chunk in indexed} == {1}
    assert "".join(chunk.page_content for chunk in indexed).count("Refund") == 3


def test_watchdog_recovers_stalled_document(monkeypatch, tmp_path):
    from datetime import UTC, datetime, timedelta

    from app.config import settings

    monkeypatch.setattr(settings, "uploads_dir", tmp_path)
    indexed_calls = []
    monkeypatch.setattr(
        documents,
        "index_document",
        lambda *args: indexed_calls.append(args),
    )

    doc_file = tmp_path / "stalled-doc.pdf"
    doc_file.write_bytes(b"%PDF-1.4")

    documents.write_document_status(
        "stalled",
        file_name="doc.pdf",
        status="indexing",
        index_attempts=0,
    )
    get_store().statuses["stalled"]["updated_at"] = datetime.now(UTC) - timedelta(
        seconds=settings.index_stale_seconds + 30
    )

    recovered = documents.recover_stalled_documents()
    assert recovered == ["stalled"]

    st = status("stalled")
    assert st["status"] == "queued"
    assert st["index_attempts"] == 1


def test_watchdog_skips_active_indexing(monkeypatch, tmp_path):
    from datetime import UTC, datetime, timedelta

    from app.config import settings

    monkeypatch.setattr(settings, "uploads_dir", tmp_path)
    doc_file = tmp_path / "busy-doc.pdf"
    doc_file.write_bytes(b"%PDF-1.4")

    documents.write_document_status(
        "busy",
        file_name="doc.pdf",
        status="indexing",
        index_attempts=0,
    )
    get_store().statuses["busy"]["updated_at"] = datetime.now(UTC) - timedelta(
        seconds=settings.index_stale_seconds + 30
    )

    with documents.track_indexing("busy"):
        recovered = documents.recover_stalled_documents()
        assert recovered == []

    st = status("busy")
    assert st["status"] == "indexing"
    assert st["index_attempts"] == 0


def test_watchdog_skips_deleted_tombstone(monkeypatch, tmp_path):
    from datetime import UTC, datetime, timedelta

    from app.config import settings

    monkeypatch.setattr(settings, "uploads_dir", tmp_path)
    doc_file = tmp_path / "tomb-doc.pdf"
    doc_file.write_bytes(b"%PDF-1.4")

    documents.write_document_status(
        "tomb",
        file_name="doc.pdf",
        status="indexing",
        index_attempts=0,
    )
    get_store().statuses["tomb"]["updated_at"] = datetime.now(UTC) - timedelta(
        seconds=settings.index_stale_seconds + 30
    )
    documents._remember_deleted("tomb")

    recovered = documents.recover_stalled_documents()
    assert recovered == []


def test_watchdog_marks_failed_when_max_attempts_reached(monkeypatch, tmp_path):
    from datetime import UTC, datetime, timedelta

    from app.config import settings

    monkeypatch.setattr(settings, "uploads_dir", tmp_path)
    doc_file = tmp_path / "exhausted-doc.pdf"
    doc_file.write_bytes(b"%PDF-1.4")

    documents.write_document_status(
        "exhausted",
        file_name="doc.pdf",
        status="indexing",
        index_attempts=settings.index_max_attempts,
    )
    get_store().statuses["exhausted"]["updated_at"] = datetime.now(UTC) - timedelta(
        seconds=settings.index_stale_seconds + 30
    )

    recovered = documents.recover_stalled_documents()
    assert recovered == []

    st = status("exhausted")
    assert st["status"] == "failed"
    assert "exceeded maximum retry attempts" in st["error"]
    assert st["index_attempts"] == settings.index_max_attempts


def test_watchdog_marks_failed_when_upload_file_missing(monkeypatch, tmp_path):
    from datetime import UTC, datetime, timedelta

    from app.config import settings

    monkeypatch.setattr(settings, "uploads_dir", tmp_path)
    documents.write_document_status(
        "missing-file",
        file_name="doc.pdf",
        status="indexing",
        index_attempts=0,
    )
    get_store().statuses["missing-file"]["updated_at"] = datetime.now(UTC) - timedelta(
        seconds=settings.index_stale_seconds + 30
    )

    recovered = documents.recover_stalled_documents()
    assert recovered == []

    st = status("missing-file")
    assert st["status"] == "failed"
    assert "could not be found" in st["error"]


def test_watchdog_respects_advisory_lock(monkeypatch):
    from contextlib import contextmanager
    from datetime import UTC, datetime, timedelta

    from app.config import settings

    documents.write_document_status(
        "locked",
        file_name="doc.pdf",
        status="indexing",
        index_attempts=0,
    )
    get_store().statuses["locked"]["updated_at"] = datetime.now(UTC) - timedelta(
        seconds=settings.index_stale_seconds + 30
    )

    @contextmanager
    def fake_advisory_lock(lock_id: int):
        yield False

    monkeypatch.setattr(get_store(), "advisory_lock", fake_advisory_lock)

    recovered = documents.recover_stalled_documents()
    assert recovered == []
    assert status("locked")["status"] == "indexing"


def test_index_failure_unwraps_retry_error_502_to_actionable_message(
    monkeypatch, tmp_path
):
    import httpx
    from tenacity import retry, retry_if_exception, stop_after_attempt, wait_none

    install_fake_indexing(monkeypatch, ["A" * 400])

    @retry(
        retry=retry_if_exception(lambda _: True),
        wait=wait_none(),
        stop=stop_after_attempt(1),
    )
    def fail_502():
        req = httpx.Request("POST", "https://api.mistral.ai/v1/embeddings")
        raise httpx.HTTPStatusError(
            "502 Bad Gateway", request=req, response=httpx.Response(502)
        )

    class BrokenEmbeddings:
        def embed_documents(self, texts):
            fail_502()

    monkeypatch.setattr(
        documents.deps, "get_embedding_model", lambda: BrokenEmbeddings()
    )
    monkeypatch.setattr(documents.settings, "embedding_max_retries", 0)

    upload = tmp_path / "fail.pdf"
    upload.write_bytes(b"%PDF-1.4")
    documents.index_pdf("doc-502", "fail.pdf", upload)

    result = status("doc-502")
    assert result["status"] == "failed"
    assert "502" in result["error"]
    assert "embedding service" in result["error"].lower()
    assert "RetryError" not in result["error"]


def test_queue_retry_increments_index_attempts(monkeypatch, tmp_path):
    from app.config import settings

    monkeypatch.setattr(settings, "uploads_dir", tmp_path)
    (tmp_path / "retry-doc-a.pdf").write_bytes(b"%PDF-1.4")
    documents.write_document_status(
        "retry-doc",
        file_name="retry.pdf",
        status="failed",
        error="Temporary failure",
        index_attempts=0,
    )

    documents.queue_retry("retry-doc")

    assert status("retry-doc")["status"] == "queued"
    assert status("retry-doc")["index_attempts"] == 1
