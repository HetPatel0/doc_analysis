"""Offline tests for pluggable object storage (local disk & S3-compatible)."""

from __future__ import annotations

import io
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import MagicMock

import pytest
from app.config import Settings, settings
from app.services import documents
from app.services.object_storage import (
    LocalObjectStorage,
    S3ObjectStorage,
    set_object_storage,
)
from app.services.store import get_store

DOC_ID = "11111111-1111-4111-8111-111111111111"
OTHER_ID = "22222222-2222-4222-8222-222222222222"


class FakeClientError(Exception):
    """Minimal stand-in for botocore.exceptions.ClientError."""

    def __init__(self, code: str, status_code: int) -> None:
        super().__init__(f"{code} ({status_code})")
        self.response = {
            "Error": {"Code": code},
            "ResponseMetadata": {"HTTPStatusCode": status_code},
        }


class _FakeStreamingBody:
    def __init__(self, data: bytes) -> None:
        self._buf = io.BytesIO(data)
        self.closed = False

    def iter_chunks(self, chunk_size: int = 65536):
        while True:
            chunk = self._buf.read(chunk_size)
            if not chunk:
                break
            yield chunk

    def close(self) -> None:
        self.closed = True


class FakeS3Client:
    """In-memory S3 client supporting the exact boto3 subset we call."""

    def __init__(self, *, page_size: int = 1000) -> None:
        self.objects: dict[str, dict] = {}
        self.page_size = page_size
        self.deleted_batches: list[list[str]] = []
        self.head_bucket_calls: list[str] = []
        self.last_bodies: list[_FakeStreamingBody] = []

    def put_object(
        self,
        *,
        Bucket: str,
        Key: str,
        Body: bytes,
        ContentType: str | None = None,
    ) -> dict:
        etag = f'"etag-{len(Body)}-{hash(Body) & 0xFFFF:x}"'
        self.objects[Key] = {
            "Bucket": Bucket,
            "Body": Body,
            "ContentType": ContentType,
            "ETag": etag,
            "LastModified": datetime(2026, 1, 2, 3, 4, 5, tzinfo=UTC),
        }
        return {"ETag": etag}

    def head_object(self, *, Bucket: str, Key: str) -> dict:
        obj = self.objects.get(Key)
        if obj is None:
            raise FakeClientError("404", 404)
        return {
            "ContentLength": len(obj["Body"]),
            "ETag": obj["ETag"],
            "LastModified": obj["LastModified"],
        }

    def get_object(
        self, *, Bucket: str, Key: str, Range: str | None = None
    ) -> dict:
        obj = self.objects.get(Key)
        if obj is None:
            raise FakeClientError("NoSuchKey", 404)
        data: bytes = obj["Body"]
        size = len(data)
        if Range:
            if not Range.startswith("bytes="):
                raise FakeClientError("InvalidRange", 416)
            start_s, end_s = Range[6:].split("-", 1)
            start = int(start_s) if start_s else max(size - int(end_s), 0)
            end = int(end_s) if (start_s and end_s) else size - 1
            if start < 0 or start >= size or end < start:
                raise FakeClientError("InvalidRange", 416)
            end = min(end, size - 1)
            sliced = data[start : end + 1]
            body = _FakeStreamingBody(sliced)
            self.last_bodies.append(body)
            return {
                "Body": body,
                "ContentLength": len(sliced),
                "ContentRange": f"bytes {start}-{end}/{size}",
                "ETag": obj["ETag"],
                "LastModified": obj["LastModified"],
            }
        body = _FakeStreamingBody(data)
        self.last_bodies.append(body)
        return {
            "Body": body,
            "ContentLength": size,
            "ETag": obj["ETag"],
            "LastModified": obj["LastModified"],
        }

    def list_objects_v2(
        self,
        *,
        Bucket: str,
        Prefix: str = "",
        ContinuationToken: str | None = None,
    ) -> dict:
        matching = sorted(key for key in self.objects if key.startswith(Prefix))
        offset = int(ContinuationToken) if ContinuationToken else 0
        page = matching[offset : offset + self.page_size]
        is_truncated = offset + self.page_size < len(matching)
        resp: dict = {
            "Contents": [{"Key": key} for key in page],
            "IsTruncated": is_truncated,
        }
        if is_truncated:
            resp["NextContinuationToken"] = str(offset + self.page_size)
        return resp

    def delete_object(self, *, Bucket: str, Key: str) -> dict:
        self.objects.pop(Key, None)
        return {}

    def delete_objects(self, *, Bucket: str, Delete: dict) -> dict:
        keys = [item["Key"] for item in Delete["Objects"]]
        self.deleted_batches.append(keys)
        for key in keys:
            self.objects.pop(key, None)
        return {"Deleted": [{"Key": key} for key in keys]}

    def download_file(self, bucket: str, key: str, filename: str) -> None:
        obj = self.objects.get(key)
        if obj is None:
            raise FakeClientError("NoSuchKey", 404)
        Path(filename).write_bytes(obj["Body"])

    def head_bucket(self, *, Bucket: str) -> dict:
        self.head_bucket_calls.append(Bucket)
        return {}


@pytest.fixture
def fake_s3():
    client = FakeS3Client()
    storage = S3ObjectStorage(
        bucket="bookify-test",
        endpoint_url="https://example.storage.supabase.co/storage/v1/s3",
        region="us-east-1",
        access_key_id="ak",
        secret_access_key="sk",
        prefix="prod",
        client=client,
    )
    set_object_storage(storage)
    yield storage, client
    set_object_storage(None)


# ---------------------------------------------------------------------------
# LocalObjectStorage
# ---------------------------------------------------------------------------


def test_local_storage_roundtrip_and_list(isolated_storage):
    storage = LocalObjectStorage()
    key = storage.put_bytes(DOC_ID, "notes.pdf", b"%PDF-1.4\nhello world")
    assert key == f"{DOC_ID}-notes.pdf"
    assert storage.find_key(DOC_ID) == key
    assert storage.exists(key)
    assert not storage.exists("does-not-exist.pdf")

    # Non-UUID files are ignored by list_uploads.
    (isolated_storage["uploads"] / "scratch.tmp").write_bytes(b"ignore me")
    storage.put_text(OTHER_ID, "page.txt", "imported text")
    assert storage.list_uploads() == {
        DOC_ID: [f"{DOC_ID}-notes.pdf"],
        OTHER_ID: [f"{OTHER_ID}-page.txt"],
    }

    with storage.materialize(key) as local_path:
        assert local_path == isolated_storage["uploads"] / key
        assert local_path.read_bytes() == b"%PDF-1.4\nhello world"
    # Materializing local storage never deletes the original file.
    assert storage.exists(key)

    storage.delete_document(DOC_ID)
    assert not storage.exists(key)
    assert storage.find_key(DOC_ID) is None


def test_local_storage_open_stream_ranges(isolated_storage):
    storage = LocalObjectStorage()
    key = storage.put_bytes(DOC_ID, "sample.bin", b"0123456789")

    full = storage.open_stream(key)
    assert full is not None
    assert full.status_code == 200
    assert b"".join(full.chunks) == b"0123456789"
    assert full.headers["Accept-Ranges"] == "bytes"
    assert full.headers["Content-Length"] == "10"

    partial = storage.open_stream(key, range_header="bytes=2-5")
    assert partial is not None
    assert partial.status_code == 206
    assert b"".join(partial.chunks) == b"2345"
    assert partial.headers["Content-Range"] == "bytes 2-5/10"
    assert partial.headers["Content-Length"] == "4"

    suffix = storage.open_stream(key, range_header="bytes=-3")
    assert suffix is not None
    assert suffix.status_code == 206
    assert b"".join(suffix.chunks) == b"789"

    unsatisfiable = storage.open_stream(key, range_header="bytes=20-30")
    assert unsatisfiable is not None
    assert unsatisfiable.status_code == 416
    assert unsatisfiable.headers["Content-Range"] == "bytes */10"

    assert storage.open_stream("missing.bin") is None


# ---------------------------------------------------------------------------
# S3ObjectStorage
# ---------------------------------------------------------------------------


def test_s3_storage_crud_prefix_and_pagination():
    client = FakeS3Client(page_size=2)
    storage = S3ObjectStorage(
        bucket="my-bucket",
        prefix="/prod/",
        client=client,
    )

    key = storage.put_bytes(
        DOC_ID, "a.pdf", b"%PDF-1.4 payload", content_type="application/pdf"
    )
    assert key == f"prod/uploads/{DOC_ID}-a.pdf"
    assert client.objects[key]["ContentType"] == "application/pdf"
    assert storage.find_key(DOC_ID) == key
    assert storage.exists(key)
    assert not storage.exists("prod/uploads/missing.pdf")

    storage.put_text(OTHER_ID, "b.txt", "hello")
    storage.put_bytes("33333333-3333-4333-8333-333333333333", "c.txt", b"c")
    client.objects["prod/uploads/not-a-uuid.txt"] = {
        "Body": b"skip",
        "ETag": '"x"',
        "LastModified": None,
    }
    assert storage.list_uploads() == {
        DOC_ID: [f"{DOC_ID}-a.pdf"],
        OTHER_ID: [f"{OTHER_ID}-b.txt"],
        "33333333-3333-4333-8333-333333333333": [
            "33333333-3333-4333-8333-333333333333-c.txt"
        ],
    }

    storage.ping()
    assert client.head_bucket_calls == ["my-bucket"]

    storage.delete_key(key)
    assert not storage.exists(key)


def test_s3_storage_delete_document_batches_over_1000():
    client = FakeS3Client(page_size=500)
    storage = S3ObjectStorage(bucket="my-bucket", client=client)
    for i in range(1005):
        client.objects[f"uploads/{DOC_ID}-{i:04d}.pdf"] = {
            "Body": b"x",
            "ETag": '"x"',
            "LastModified": None,
        }

    storage.delete_document(DOC_ID)

    assert [len(batch) for batch in client.deleted_batches] == [1000, 5]
    assert storage.find_key(DOC_ID) is None


def test_s3_storage_exists_reraises_non_404():
    client = FakeS3Client()
    client.head_object = MagicMock(side_effect=FakeClientError("AccessDenied", 403))
    storage = S3ObjectStorage(bucket="my-bucket", client=client)

    with pytest.raises(FakeClientError, match="AccessDenied"):
        storage.exists("uploads/secret.pdf")


def test_s3_storage_materialize_cleans_up_temp_file(fake_s3):
    storage, _ = fake_s3
    key = storage.put_bytes(DOC_ID, "report.pdf", b"%PDF-1.4\ntemp-test")

    captured_path: Path | None = None
    with pytest.raises(RuntimeError, match="boom"):
        with storage.materialize(key) as local_path:
            captured_path = local_path
            assert local_path.is_file()
            assert local_path.suffix == ".pdf"
            assert local_path.read_bytes() == b"%PDF-1.4\ntemp-test"
            raise RuntimeError("boom")

    assert captured_path is not None
    assert not captured_path.exists()


def test_s3_storage_open_stream_range_if_range_416_404(fake_s3):
    storage, client = fake_s3
    key = storage.put_bytes(DOC_ID, "data.pdf", b"abcdefghij")
    etag = client.objects[key]["ETag"]

    full = storage.open_stream(key)
    assert full is not None
    assert full.status_code == 200
    assert b"".join(full.chunks) == b"abcdefghij"
    assert full.headers["ETag"] == etag
    assert full.headers["Content-Length"] == "10"
    assert full.headers["Accept-Ranges"] == "bytes"
    assert full.headers["Last-Modified"] == "Fri, 02 Jan 2026 03:04:05 GMT"
    assert client.last_bodies[-1].closed

    matched = storage.open_stream(
        key, range_header="bytes=1-3", if_range_header=etag
    )
    assert matched is not None
    assert matched.status_code == 206
    assert b"".join(matched.chunks) == b"bcd"
    assert matched.headers["Content-Range"] == "bytes 1-3/10"

    stale = storage.open_stream(
        key, range_header="bytes=1-3", if_range_header='"stale-etag"'
    )
    assert stale is not None
    assert stale.status_code == 200
    assert b"".join(stale.chunks) == b"abcdefghij"

    bad_range = storage.open_stream(key, range_header="bytes=99-120")
    assert bad_range is not None
    assert bad_range.status_code == 416
    assert bad_range.headers["Content-Range"] == "bytes */10"

    assert storage.open_stream("prod/uploads/missing.pdf") is None
    assert (
        storage.open_stream(
            "prod/uploads/missing.pdf",
            range_header="bytes=0-1",
            if_range_header=etag,
        )
        is None
    )


# ---------------------------------------------------------------------------
# FastAPI streaming route & document lifecycle with S3
# ---------------------------------------------------------------------------


def test_file_route_streams_s3_with_range_and_if_range(client, fake_s3):
    storage, s3_client = fake_s3
    key = storage.put_bytes(
        DOC_ID, "a.pdf", b"%PDF-1.4-0123456789", content_type="application/pdf"
    )
    etag = s3_client.objects[key]["ETag"]
    documents.write_document_status(DOC_ID, file_name="a.pdf", status="ready")

    full = client.get(f"/documents/{DOC_ID}/file")
    assert full.status_code == 200
    assert full.content == b"%PDF-1.4-0123456789"
    assert full.headers["content-type"] == "application/pdf"
    assert full.headers["accept-ranges"] == "bytes"
    assert full.headers["etag"] == etag
    assert "a.pdf" in full.headers["content-disposition"]

    partial = client.get(
        f"/documents/{DOC_ID}/file",
        headers={"Range": "bytes=0-7", "If-Range": etag},
    )
    assert partial.status_code == 206
    assert partial.content == b"%PDF-1.4"
    assert partial.headers["content-range"] == "bytes 0-7/19"

    stale = client.get(
        f"/documents/{DOC_ID}/file",
        headers={"Range": "bytes=0-7", "If-Range": '"other-etag"'},
    )
    assert stale.status_code == 200
    assert stale.content == b"%PDF-1.4-0123456789"

    unsat = client.get(
        f"/documents/{DOC_ID}/file",
        headers={"Range": "bytes=100-200"},
    )
    assert unsat.status_code == 416
    assert unsat.headers["content-range"] == "bytes */19"
    assert "cache-control" not in unsat.headers
    assert "content-disposition" not in unsat.headers


def test_file_route_s3_404_for_orphan_and_missing_and_text_view(client, fake_s3):
    storage, _ = fake_s3
    storage.put_bytes(DOC_ID, "orphan.pdf", b"%PDF-1.4")
    assert client.get(f"/documents/{DOC_ID}/file").status_code == 404

    documents.write_document_status(OTHER_ID, file_name="missing.pdf", status="ready")
    assert client.get(f"/documents/{OTHER_ID}/file").status_code == 404

    text_id = "44444444-4444-4444-8444-444444444444"
    storage.put_text(text_id, "notes.txt", "line1\r\nline2")
    documents.write_document_status(
        text_id,
        file_name="notes.txt",
        status="ready",
        source_kind="txt",
        mime_type="text/plain; charset=utf-8",
    )
    text_resp = client.get(f"/documents/{text_id}/file?view=text")
    assert text_resp.status_code == 200
    assert text_resp.text == "line1\nline2"


def test_s3_upload_cleanup_retry_delete_and_index(fake_s3, monkeypatch):
    storage, s3_client = fake_s3
    store = get_store()

    # Upload succeeds -> upload_path is the S3 key string.
    queued = documents.enqueue_upload(
        "brief.pdf", "application/pdf", b"%PDF-1.4\nbody"
    )
    assert isinstance(queued.upload_path, str)
    assert queued.upload_path.startswith("prod/uploads/")
    assert storage.exists(queued.upload_path)

    # DB failure during enqueue cleans up the S3 object.
    orig_write = store.write_status
    monkeypatch.setattr(
        store,
        "write_status",
        MagicMock(side_effect=RuntimeError("DB down")),
    )
    with pytest.raises(RuntimeError, match="DB down"):
        documents.enqueue_upload("orphan.pdf", "application/pdf", b"%PDF-1.4\nx")
    assert list(s3_client.objects.keys()) == [queued.upload_path]
    monkeypatch.setattr(store, "write_status", orig_write)

    # Indexing materializes the S3 key to a temp file and removes it on error.
    seen_paths: list[Path] = []

    def fail_loader(path: Path, kind: str):
        seen_paths.append(path)
        assert path.is_file()
        raise ValueError("corrupt file")

    monkeypatch.setattr(documents.loaders, "load_document", fail_loader)
    monkeypatch.setattr(settings, "ocr_provider", "off")
    documents.index_document(
        queued.document_id,
        queued.file_name,
        queued.upload_path,
        queued.source_kind,
        queued.mime_type,
    )
    assert seen_paths and not seen_paths[0].exists()
    assert store.read_status(queued.document_id)["status"] == "failed"

    # Retry returns the S3 key.
    retried = documents.queue_retry(queued.document_id)
    assert retried.upload_path == queued.upload_path
    assert store.read_status(queued.document_id)["status"] == "queued"

    # Delete removes both status row and S3 object.
    documents.delete_document(queued.document_id)
    assert store.read_status(queued.document_id) is None
    assert not storage.exists(queued.upload_path)


# ---------------------------------------------------------------------------
# Settings validation & data_safety_check S3 support
# ---------------------------------------------------------------------------


def _make_settings(**overrides) -> Settings:
    cfg = Settings()
    for name, value in overrides.items():
        setattr(cfg, name, value)
    return cfg


def test_validate_production_config(tmp_path):
    bad_backend = _make_settings(storage_backend="gcs")
    with pytest.raises(RuntimeError, match="Invalid BOOKIFY_STORAGE_BACKEND"):
        bad_backend.validate_production_config()

    missing_s3 = _make_settings(
        environment="development",
        storage_backend="s3",
        s3_bucket="",
        s3_access_key_id="",
        s3_secret_access_key="",
    )
    with pytest.raises(RuntimeError, match="S3_BUCKET.*S3_ACCESS_KEY_ID"):
        missing_s3.validate_production_config()

    missing_secret = _make_settings(
        environment="production",
        storage_backend="local",
        api_secret="",
    )
    with pytest.raises(RuntimeError, match="BOOKIFY_API_SECRET"):
        missing_secret.validate_production_config()

    valid = _make_settings(
        environment="production",
        storage_backend="s3",
        s3_bucket="bookify",
        s3_access_key_id="ak",
        s3_secret_access_key="sk",
        api_secret="super-secret",
        uploads_dir=tmp_path / "should-not-be-created",
        vectorstores_dir=tmp_path / "also-not-created",
    )
    valid.validate_production_config()
    valid.ensure_storage_dirs()
    assert not valid.uploads_dir.exists()
    assert not valid.vectorstores_dir.exists()


def test_data_safety_check_supports_s3_storage(fake_s3, monkeypatch, capsys):
    from contextlib import contextmanager

    from scripts import data_safety_check as safety

    storage, _ = fake_s3
    storage.put_bytes(DOC_ID, "a.pdf", b"%PDF-1.4")
    monkeypatch.setattr(settings, "storage_backend", "s3")
    monkeypatch.setattr(settings, "s3_bucket", "bookify-test")
    monkeypatch.setattr(settings, "s3_prefix", "prod")
    monkeypatch.setattr(settings, "database_url", "postgresql://u:p@db.example/bookify")

    class _FakeCursor:
        def __init__(self) -> None:
            self._result: list = []

        def execute(self, sql: str) -> None:
            if "pg_extension" in sql:
                self._result = [(True,)]
            elif "to_regclass" in sql:
                self._result = [(True, True, True, True)]
            elif "from document_index" in sql:
                self._result = [(DOC_ID, "ready", 2)]
            elif "from document_chunk" in sql:
                self._result = [(DOC_ID, 2)]
            elif 'from "document"' in sql:
                self._result = [(DOC_ID,)]
            elif "from message" in sql:
                self._result = [(DOC_ID, 1)]
            else:
                self._result = []

        def fetchone(self):
            return self._result[0] if self._result else None

        def fetchall(self):
            return self._result

    class _FakeConn:
        def cursor(self):
            return _FakeCursor()

    @contextmanager
    def _fake_connect(*args, **kwargs):
        yield _FakeConn()

    monkeypatch.setattr("psycopg.connect", _fake_connect)

    exit_code = safety.main([])
    out = capsys.readouterr().out
    assert exit_code == 0
    assert "uploads=s3://bookify-test/prod/uploads/" in out
    assert "upload_files=1" in out
    assert "OK: no data safety errors" in out
