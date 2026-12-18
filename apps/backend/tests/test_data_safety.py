"""Offline tests for Phase 4.5 data safety.

Covers deletion invariants (files + chunks + status + legacy artifacts), the
reindex script's copy-target overrides (Neon branch + copied uploads dir), and
the read-only ``scripts/data_safety_check.py`` rules.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from app.config import settings
from app.services import documents, loaders
from app.services.store import get_store
from langchain_core.documents import Document
from scripts import data_safety_check as safety
from scripts import reindex_documents as reindex

DOC_ID = "11111111-1111-4111-8111-111111111111"
OTHER_ID = "22222222-2222-4222-8222-222222222222"


def _make_doc(text: str = "hello") -> Document:
    return Document(
        page_content=text,
        metadata={
            "chunk_index": 0,
            "page_number": 1,
            "source_label": "p. 1, chunk 1",
        },
    )


def _seed_document(
    document_id: str,
    *,
    file_name: str = "notes.pdf",
    body: bytes = b"%PDF-1.4\nbody",
    kind: str = loaders.PDF,
) -> Path:
    settings.ensure_storage_dirs()
    upload_path = settings.uploads_dir / f"{document_id}-{file_name}"
    upload_path.write_bytes(body)
    documents.write_document_status(
        document_id,
        file_name=file_name,
        status="ready",
        source_kind=kind,
        mime_type=loaders.mime_type_for(kind),
        chunks_indexed=1,
    )
    store = get_store()
    store.replace_chunks(document_id, [_make_doc()], [[1.0, 0.0]])

    legacy_dir = settings.vectorstores_dir / document_id
    legacy_dir.mkdir()
    (legacy_dir / "index.bin").write_bytes(b"legacy")
    (settings.vectorstores_dir / f"{document_id}.json").write_text("{}")
    return upload_path


# -- deletion invariants -----------------------------------------------------


def test_delete_removes_upload_chunks_status_legacy_and_cache(isolated_storage):
    upload_path = _seed_document(DOC_ID)
    store = get_store()
    assert store.count_chunks(DOC_ID) == 1

    documents.delete_document(DOC_ID)

    assert not upload_path.exists()
    assert list(settings.uploads_dir.glob(f"{DOC_ID}-*")) == []
    assert store.read_status(DOC_ID) is None
    assert store.count_chunks(DOC_ID) == 0
    assert not (settings.vectorstores_dir / DOC_ID).exists()
    assert not (settings.vectorstores_dir / f"{DOC_ID}.json").exists()
    assert documents._cached_file_metadata(store, DOC_ID) is None


def test_delete_leaves_other_documents_untouched(isolated_storage):
    first = _seed_document(DOC_ID, file_name="one.pdf")
    second = _seed_document(OTHER_ID, file_name="two.pdf")

    documents.delete_document(DOC_ID)

    assert not first.exists()
    assert second.exists()
    assert get_store().read_status(OTHER_ID)["status"] == "ready"
    assert get_store().count_chunks(OTHER_ID) == 1


def test_delete_url_import_removes_stored_text_file(isolated_storage):
    upload_path = _seed_document(
        DOC_ID,
        file_name="Page.txt",
        body=b"imported text",
        kind=loaders.URL,
    )

    documents.delete_document(DOC_ID)

    assert not upload_path.exists()
    assert get_store().read_status(DOC_ID) is None


def test_delete_api_removes_document_and_404s_afterwards(client, isolated_storage):
    upload_path = _seed_document(DOC_ID)

    response = client.delete(f"/documents/{DOC_ID}")

    assert response.status_code == 200
    assert response.json() == {"document_id": DOC_ID, "status": "deleted"}
    assert not upload_path.exists()
    assert get_store().count_chunks(DOC_ID) == 0
    assert client.get(f"/documents/{DOC_ID}").status_code == 404
    assert client.delete(f"/documents/{DOC_ID}").status_code == 404


# -- data_safety_check rules -------------------------------------------------


def test_clean_snapshot_has_no_issues():
    snapshot = safety.Snapshot(
        upload_files={"doc1": ["doc1-a.pdf"]},
        index_rows={"doc1": safety.IndexRow("ready", 2)},
        chunk_counts={"doc1": 2},
        frontend_document_ids={"doc1"},
        message_counts={"doc1": 3},
    )

    assert safety.check_snapshot(snapshot) == []


def test_check_snapshot_flags_orphans_and_missing_data():
    snapshot = safety.Snapshot(
        upload_files={
            "file-orphan": ["file-orphan-left.txt"],
            "mismatch": ["mismatch-a.pdf"],
            "backend-only": ["backend-only-a.pdf"],
        },
        index_rows={
            "ready-no-chunks": safety.IndexRow("ready", 1),
            "mismatch": safety.IndexRow("ready", 5),
            "backend-only": safety.IndexRow("indexing", None),
        },
        chunk_counts={"mismatch": 2, "chunk-orphan": 3},
        frontend_document_ids={"front-orphan", "mismatch"},
        message_counts={"msg-orphan": 4, "mismatch": 1},
    )

    issues = safety.check_snapshot(snapshot)
    errors = {issue.code for issue in issues if issue.severity == "error"}
    warnings = {issue.code for issue in issues if issue.severity == "warning"}

    assert errors == {
        "ready_without_chunks",
        "missing_upload_file",
        "orphan_chunks",
        "orphan_upload_file",
        "workspace_document_without_index_row",
        "orphan_messages",
    }
    assert warnings == {
        "chunk_count_mismatch",
        "index_row_without_workspace_document",
    }


def test_check_snapshot_flags_missing_extension_and_tables():
    snapshot = safety.Snapshot(
        upload_files={},
        index_rows={},
        chunk_counts={},
        frontend_document_ids=set(),
        message_counts={},
        vector_extension=False,
        backend_tables_present=False,
        message_table_present=False,
    )

    issues = safety.check_snapshot(snapshot)
    codes = {(issue.severity, issue.code) for issue in issues}

    assert ("error", "missing_vector_extension") in codes
    assert ("error", "missing_backend_tables") in codes
    assert ("warning", "missing_message_table") in codes


def test_check_deleted_document_is_clean_when_only_other_docs_exist():
    snapshot = safety.Snapshot(
        upload_files={"other": ["other-a.pdf"]},
        index_rows={"other": safety.IndexRow("ready", 1)},
        chunk_counts={"other": 1},
        frontend_document_ids={"other"},
        message_counts={"other": 1},
    )

    assert safety.check_deleted_document("deleted-id", snapshot) == []


def test_check_deleted_document_lists_every_remaining_trace():
    snapshot = safety.Snapshot(
        upload_files={DOC_ID: [f"{DOC_ID}-notes.pdf"]},
        index_rows={DOC_ID: safety.IndexRow("ready", 2)},
        chunk_counts={DOC_ID: 2},
        frontend_document_ids={DOC_ID},
        message_counts={DOC_ID: 3},
    )

    issues = safety.check_deleted_document(DOC_ID, snapshot)
    codes = {issue.code for issue in issues}

    assert codes == {
        "deleted_document_upload_remains",
        "deleted_document_index_remains",
        "deleted_document_chunks_remain",
        "deleted_document_workspace_row_remains",
        "deleted_document_messages_remain",
    }


def test_scan_upload_files_groups_matching_files_and_ignores_others(tmp_path):
    (tmp_path / f"{DOC_ID}-notes.pdf").write_bytes(b"pdf")
    (tmp_path / f"{DOC_ID}-extra.txt").write_text("extra")
    (tmp_path / f"{OTHER_ID}-other.docx").write_bytes(b"docx")
    (tmp_path / "not-a-document.txt").write_text("noise")
    (tmp_path / f"{DOC_ID}-directory").mkdir()

    files = safety.scan_upload_files(tmp_path)

    assert files == {
        DOC_ID: [f"{DOC_ID}-extra.txt", f"{DOC_ID}-notes.pdf"],
        OTHER_ID: [f"{OTHER_ID}-other.docx"],
    }


def test_collect_snapshot_maps_database_rows(tmp_path):
    class _FakeCursor:
        def __init__(self) -> None:
            self.query = ""

        def execute(self, query: str) -> None:
            self.query = " ".join(query.split())

        def fetchone(self):
            if "pg_extension" in self.query:
                return (True,)
            if "to_regclass" in self.query:
                return (True, True, True, True)
            return None

        def fetchall(self):
            if "from document_index" in self.query:
                return [("doc1", "ready", 1)]
            if "from document_chunk" in self.query:
                return [("doc1", 1)]
            if 'from "document"' in self.query:
                return [("doc1",)]
            if "from message" in self.query:
                return [("doc1", 2)]
            raise AssertionError(f"unexpected query: {self.query}")

    class _FakeConnection:
        def cursor(self):
            return _FakeCursor()

    (tmp_path / f"{DOC_ID}-notes.pdf").write_bytes(b"pdf")

    snapshot = safety.collect_snapshot(_FakeConnection(), tmp_path)

    assert snapshot.upload_files == {DOC_ID: [f"{DOC_ID}-notes.pdf"]}
    assert snapshot.index_rows == {"doc1": safety.IndexRow("ready", 1)}
    assert snapshot.chunk_counts == {"doc1": 1}
    assert snapshot.frontend_document_ids == {"doc1"}
    assert snapshot.message_counts == {"doc1": 2}
    assert snapshot.vector_extension is True
    assert snapshot.backend_tables_present is True


# -- reindex script copy overrides -------------------------------------------


def test_reindex_target_overrides_hide_credentials(monkeypatch, tmp_path):
    monkeypatch.setattr(settings, "database_url", settings.database_url)
    monkeypatch.setattr(settings, "store_backend", settings.store_backend)
    monkeypatch.setattr(settings, "uploads_dir", settings.uploads_dir)

    args = reindex.parse_args(
        [
            "--database-url",
            "postgresql://user:supersecret@copy.neon.tech/bookify?sslmode=require",
            "--uploads-dir",
            str(tmp_path),
        ]
    )
    reindex.apply_target_overrides(args)

    assert settings.database_url.startswith("postgresql://user:supersecret@")
    assert settings.store_backend == "postgres"
    assert settings.uploads_dir == tmp_path.resolve()

    described = reindex.describe_target(settings.database_url, settings.uploads_dir)
    assert "copy.neon.tech/bookify" in described
    assert "supersecret" not in described


def test_reindex_dry_run_and_index_against_copied_uploads(
    monkeypatch, tmp_path, capsys
):
    uploads_copy = tmp_path / "uploads-copy"
    uploads_copy.mkdir()
    upload_path = uploads_copy / f"{DOC_ID}-notes.txt"
    upload_path.write_text("copied upload body")

    monkeypatch.setattr(settings, "store_backend", "memory")
    monkeypatch.setattr(settings, "database_url", "")
    monkeypatch.setattr(settings, "uploads_dir", uploads_copy)

    calls: list[tuple] = []

    def fake_index_document(
        document_id, file_name, upload_path_arg, source_kind, mime_type, **kwargs
    ):
        calls.append((document_id, file_name, upload_path_arg, source_kind, mime_type))
        get_store().write_status(
            document_id,
            file_name=file_name,
            status="ready",
            source_kind=source_kind,
            mime_type=mime_type,
            chunks_indexed=1,
        )

    monkeypatch.setattr(documents, "index_document", fake_index_document)

    dry_run_code = reindex.main(
        ["--uploads-dir", str(uploads_copy), "--document-id", DOC_ID, "--dry-run"]
    )
    dry_output = capsys.readouterr().out
    assert dry_run_code == 0
    assert "would re-index" in dry_output
    assert calls == []

    code = reindex.main(["--uploads-dir", str(uploads_copy), "--document-id", DOC_ID])
    output = capsys.readouterr().out

    assert code == 0
    assert "Target: store=memory" in output
    assert "ok (1 chunks)" in output
    assert calls == [
        (
            DOC_ID,
            "notes.txt",
            upload_path,
            loaders.TXT,
            loaders.mime_type_for(loaders.TXT),
        )
    ]


def test_reindex_rejects_missing_uploads_copy(monkeypatch, tmp_path, capsys):
    monkeypatch.setattr(settings, "store_backend", "memory")
    monkeypatch.setattr(settings, "database_url", "")
    monkeypatch.setattr(settings, "uploads_dir", settings.uploads_dir)

    missing = tmp_path / "does-not-exist"
    code = reindex.main(["--uploads-dir", str(missing)])

    assert code == 2
    assert "Uploads directory does not exist" in capsys.readouterr().err


@pytest.mark.parametrize("document_id", [DOC_ID, OTHER_ID])
def test_describe_target_never_leaks_password(document_id):
    described = reindex.describe_target(
        f"postgresql://user:{document_id}@host.neon.tech/db",
        Path("/tmp/uploads"),
    )
    assert document_id not in described
