"""Pluggable object storage for uploaded documents (local disk or S3-compatible).

Keeping original uploads behind this small seam lets local development and the
offline test suite keep writing to ``$BOOKIFY_STORAGE_DIR/uploads/`` while
production runs completely stateless against any S3-compatible bucket:

- Supabase Storage (S3 endpoint, free tier without credit card)
- Cloudflare R2 (10 GB free, $0 egress)
- AWS S3 / MinIO

Switching providers later is purely an environment-variable change plus copying
existing objects with the same relative keys (``uploads/<document_id>-<name>``).
"""

from __future__ import annotations

import logging
import re
import tempfile
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Protocol

from app.config import settings

logger = logging.getLogger(__name__)

UPLOAD_NAME_RE = re.compile(
    r"^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-(.+)$"
)
STREAM_CHUNK_BYTES = 64 * 1024
_DELETE_BATCH_SIZE = 1000


@dataclass(frozen=True)
class ObjectStream:
    """Streaming HTTP-ready response payload for an object or byte range."""

    status_code: int
    chunks: Iterator[bytes]
    headers: dict[str, str] = field(default_factory=dict)


class ObjectStorage(Protocol):
    """Minimal storage interface used by documents service and maintenance tools."""

    is_local: bool

    def put_bytes(
        self,
        document_id: str,
        file_name: str,
        data: bytes,
        *,
        content_type: str | None = None,
    ) -> str: ...

    def put_text(
        self,
        document_id: str,
        file_name: str,
        text: str,
        *,
        content_type: str = "text/plain; charset=utf-8",
    ) -> str: ...

    def find_key(self, document_id: str) -> str | None: ...

    def exists(self, key: str) -> bool: ...

    def delete_key(self, key: str) -> None: ...

    def delete_document(self, document_id: str) -> None: ...

    def list_uploads(self) -> dict[str, list[str]]: ...

    def materialize(self, key: str): ...

    def open_stream(
        self,
        key: str,
        *,
        range_header: str | None = None,
        if_range_header: str | None = None,
    ) -> ObjectStream | None: ...

    def ping(self) -> None: ...


def _upload_basename(document_id: str, file_name: str) -> str:
    return f"{document_id}-{file_name}"


def _format_http_date(value: Any) -> str | None:
    if value is None:
        return None
    if hasattr(value, "strftime"):
        return value.strftime("%a, %d %b %Y %H:%M:%S GMT")
    return str(value)


def _response_headers_from_s3(meta: dict[str, Any]) -> dict[str, str]:
    headers: dict[str, str] = {"Accept-Ranges": "bytes"}
    content_length = meta.get("ContentLength")
    if content_length is not None:
        headers["Content-Length"] = str(content_length)
    content_range = meta.get("ContentRange")
    if content_range:
        headers["Content-Range"] = str(content_range)
    etag = meta.get("ETag")
    if etag:
        headers["ETag"] = str(etag)
    last_modified = _format_http_date(meta.get("LastModified"))
    if last_modified:
        headers["Last-Modified"] = last_modified
    return headers


def _parse_single_byte_range(range_header: str, size: int) -> tuple[int, int] | None:
    """Parse ``bytes=start-end`` for local streaming/testing."""
    if not range_header or not range_header.startswith("bytes="):
        return None
    spec = range_header[6:].strip()
    if "," in spec or "-" not in spec:
        return None
    start_s, end_s = spec.split("-", 1)
    if not start_s and not end_s:
        return None
    if not start_s:
        suffix = int(end_s)
        if suffix <= 0 or size == 0:
            return None
        return max(size - suffix, 0), size - 1
    start = int(start_s)
    end = int(end_s) if end_s else size - 1
    if start < 0 or start >= size or end < start:
        return None
    return start, min(end, size - 1)


def _iter_s3_body(body: Any) -> Iterator[bytes]:
    try:
        if hasattr(body, "iter_chunks"):
            for chunk in body.iter_chunks(chunk_size=STREAM_CHUNK_BYTES):
                if chunk:
                    yield chunk
        else:
            while True:
                chunk = body.read(STREAM_CHUNK_BYTES)
                if not chunk:
                    break
                yield chunk
    finally:
        close = getattr(body, "close", None)
        if callable(close):
            close()


def _error_code_and_status(exc: Exception) -> tuple[str, int | None]:
    response = getattr(exc, "response", None)
    if not isinstance(response, dict):
        return "", None
    error = response.get("Error") or {}
    meta = response.get("ResponseMetadata") or {}
    code = str(error.get("Code") or "")
    status = meta.get("HTTPStatusCode")
    return code, int(status) if status is not None else None


class LocalObjectStorage:
    """Local filesystem adapter backed by ``settings.uploads_dir``."""

    is_local: bool = True

    def _path_for_key(self, key: str) -> Path:
        candidate = Path(key)
        if candidate.is_absolute():
            return candidate
        return settings.uploads_dir / key

    def put_bytes(
        self,
        document_id: str,
        file_name: str,
        data: bytes,
        *,
        content_type: str | None = None,
    ) -> str:
        settings.ensure_storage_dirs()
        key = _upload_basename(document_id, file_name)
        (settings.uploads_dir / key).write_bytes(data)
        return key

    def put_text(
        self,
        document_id: str,
        file_name: str,
        text: str,
        *,
        content_type: str = "text/plain; charset=utf-8",
    ) -> str:
        settings.ensure_storage_dirs()
        key = _upload_basename(document_id, file_name)
        (settings.uploads_dir / key).write_text(text, encoding="utf-8")
        return key

    def find_key(self, document_id: str) -> str | None:
        for upload_path in settings.uploads_dir.glob(f"{document_id}-*"):
            if upload_path.is_file():
                return upload_path.name
        return None

    def exists(self, key: str) -> bool:
        return self._path_for_key(key).is_file()

    def delete_key(self, key: str) -> None:
        self._path_for_key(key).unlink(missing_ok=True)

    def delete_document(self, document_id: str) -> None:
        for upload_path in settings.uploads_dir.glob(f"{document_id}-*"):
            if upload_path.is_file():
                upload_path.unlink(missing_ok=True)

    def list_uploads(self) -> dict[str, list[str]]:
        files: dict[str, list[str]] = {}
        if not settings.uploads_dir.is_dir():
            return files
        for path in sorted(settings.uploads_dir.iterdir()):
            if not path.is_file():
                continue
            match = UPLOAD_NAME_RE.match(path.name)
            if match is None:
                continue
            files.setdefault(match.group(1), []).append(path.name)
        return files

    @contextmanager
    def materialize(self, key: str) -> Iterator[Path]:
        yield self._path_for_key(key)

    def open_stream(
        self,
        key: str,
        *,
        range_header: str | None = None,
        if_range_header: str | None = None,
    ) -> ObjectStream | None:
        path = self._path_for_key(key)
        if not path.is_file():
            return None
        size = path.stat().st_size
        headers: dict[str, str] = {"Accept-Ranges": "bytes"}
        selected_range: tuple[int, int] | None = None

        if range_header:
            try:
                selected_range = _parse_single_byte_range(range_header, size)
            except ValueError:
                selected_range = None
            if selected_range is None:
                return ObjectStream(
                    status_code=416,
                    chunks=iter(()),
                    headers={
                        "Accept-Ranges": "bytes",
                        "Content-Range": f"bytes */{size}",
                    },
                )

        if selected_range is not None:
            start, end = selected_range
            length = end - start + 1
            headers["Content-Length"] = str(length)
            headers["Content-Range"] = f"bytes {start}-{end}/{size}"

            def _iter_range() -> Iterator[bytes]:
                remaining = length
                with path.open("rb") as handle:
                    handle.seek(start)
                    while remaining > 0:
                        chunk = handle.read(min(STREAM_CHUNK_BYTES, remaining))
                        if not chunk:
                            break
                        remaining -= len(chunk)
                        yield chunk

            return ObjectStream(status_code=206, chunks=_iter_range(), headers=headers)

        headers["Content-Length"] = str(size)

        def _iter_all() -> Iterator[bytes]:
            with path.open("rb") as handle:
                while True:
                    chunk = handle.read(STREAM_CHUNK_BYTES)
                    if not chunk:
                        break
                    yield chunk

        return ObjectStream(status_code=200, chunks=_iter_all(), headers=headers)

    def ping(self) -> None:
        settings.ensure_storage_dirs()


class S3ObjectStorage:
    """S3-compatible object storage (Supabase Storage, Cloudflare R2, AWS S3)."""

    is_local: bool = False

    def __init__(
        self,
        *,
        bucket: str,
        endpoint_url: str = "",
        region: str = "auto",
        access_key_id: str = "",
        secret_access_key: str = "",
        prefix: str = "",
        force_path_style: bool = True,
        client: Any | None = None,
    ) -> None:
        if not bucket:
            raise ValueError("S3_BUCKET is required when BOOKIFY_STORAGE_BACKEND=s3.")
        self._bucket = bucket
        self._endpoint_url = endpoint_url.strip() or None
        self._region = region.strip() or "auto"
        self._access_key_id = access_key_id
        self._secret_access_key = secret_access_key
        self._prefix = prefix.strip("/")
        self._force_path_style = force_path_style
        self._client = client
        self._client_lock = threading.Lock()

    def _get_client(self) -> Any:
        if self._client is not None:
            return self._client
        with self._client_lock:
            if self._client is not None:
                return self._client
            import boto3
            from botocore.config import Config

            boto_config = Config(
                signature_version="s3v4",
                s3={"addressing_style": "path" if self._force_path_style else "auto"},
            )
            kwargs: dict[str, Any] = {
                "service_name": "s3",
                "region_name": self._region,
                "config": boto_config,
            }
            if self._endpoint_url:
                kwargs["endpoint_url"] = self._endpoint_url
            if self._access_key_id:
                kwargs["aws_access_key_id"] = self._access_key_id
            if self._secret_access_key:
                kwargs["aws_secret_access_key"] = self._secret_access_key
            self._client = boto3.client(**kwargs)
            return self._client

    def _uploads_prefix(self) -> str:
        if self._prefix:
            return f"{self._prefix}/uploads/"
        return "uploads/"

    def _key_for(self, document_id: str, file_name: str) -> str:
        return f"{self._uploads_prefix()}{_upload_basename(document_id, file_name)}"

    def _doc_prefix(self, document_id: str) -> str:
        return f"{self._uploads_prefix()}{document_id}-"

    def _list_keys(self, prefix: str) -> list[str]:
        client = self._get_client()
        keys: list[str] = []
        token: str | None = None
        while True:
            params: dict[str, Any] = {"Bucket": self._bucket, "Prefix": prefix}
            if token:
                params["ContinuationToken"] = token
            resp = client.list_objects_v2(**params)
            for item in resp.get("Contents") or []:
                key = item.get("Key")
                if key:
                    keys.append(str(key))
            if not resp.get("IsTruncated"):
                break
            token = resp.get("NextContinuationToken")
            if not token:
                break
        return keys

    def put_bytes(
        self,
        document_id: str,
        file_name: str,
        data: bytes,
        *,
        content_type: str | None = None,
    ) -> str:
        key = self._key_for(document_id, file_name)
        kwargs: dict[str, Any] = {
            "Bucket": self._bucket,
            "Key": key,
            "Body": data,
        }
        if content_type:
            kwargs["ContentType"] = content_type
        self._get_client().put_object(**kwargs)
        return key

    def put_text(
        self,
        document_id: str,
        file_name: str,
        text: str,
        *,
        content_type: str = "text/plain; charset=utf-8",
    ) -> str:
        return self.put_bytes(
            document_id,
            file_name,
            text.encode("utf-8"),
            content_type=content_type,
        )

    def find_key(self, document_id: str) -> str | None:
        keys = self._list_keys(self._doc_prefix(document_id))
        return keys[0] if keys else None

    def exists(self, key: str) -> bool:
        try:
            self._get_client().head_object(Bucket=self._bucket, Key=key)
            return True
        except Exception as exc:
            code, status = _error_code_and_status(exc)
            if code in {"404", "NoSuchKey", "NotFound"} or status == 404:
                return False
            raise

    def delete_key(self, key: str) -> None:
        self._get_client().delete_object(Bucket=self._bucket, Key=key)

    def delete_document(self, document_id: str) -> None:
        keys = self._list_keys(self._doc_prefix(document_id))
        if not keys:
            return
        client = self._get_client()
        for start in range(0, len(keys), _DELETE_BATCH_SIZE):
            batch = keys[start : start + _DELETE_BATCH_SIZE]
            client.delete_objects(
                Bucket=self._bucket,
                Delete={"Objects": [{"Key": key} for key in batch], "Quiet": True},
            )

    def list_uploads(self) -> dict[str, list[str]]:
        prefix = self._uploads_prefix()
        files: dict[str, list[str]] = {}
        for key in sorted(self._list_keys(prefix)):
            name = key[len(prefix) :] if key.startswith(prefix) else Path(key).name
            match = UPLOAD_NAME_RE.match(name)
            if match is None:
                continue
            files.setdefault(match.group(1), []).append(name)
        return files

    @contextmanager
    def materialize(self, key: str) -> Iterator[Path]:
        suffix = Path(key).suffix
        with tempfile.NamedTemporaryFile(
            prefix="bookify-", suffix=suffix, delete=False
        ) as handle:
            tmp_path = Path(handle.name)
        try:
            self._get_client().download_file(self._bucket, key, str(tmp_path))
            yield tmp_path
        finally:
            tmp_path.unlink(missing_ok=True)

    def open_stream(
        self,
        key: str,
        *,
        range_header: str | None = None,
        if_range_header: str | None = None,
    ) -> ObjectStream | None:
        client = self._get_client()
        kwargs: dict[str, Any] = {"Bucket": self._bucket, "Key": key}
        if range_header:
            kwargs["Range"] = range_header
        if if_range_header and range_header:
            # S3 does not have a single universal If-Range param; compare ETag
            # via head_object when a validator is provided so stale PDF.js range
            # requests gracefully fall back to a full 200 response (RFC 9110).
            try:
                head = client.head_object(Bucket=self._bucket, Key=key)
            except Exception as exc:
                code, status = _error_code_and_status(exc)
                if code in {"404", "NoSuchKey", "NotFound"} or status == 404:
                    return None
                raise
            current_etag = str(head.get("ETag") or "").strip()
            if current_etag and current_etag != if_range_header.strip():
                kwargs.pop("Range", None)

        try:
            response = client.get_object(**kwargs)
        except Exception as exc:
            code, status = _error_code_and_status(exc)
            if code in {"404", "NoSuchKey", "NotFound"} or status == 404:
                return None
            if code in {"InvalidRange", "416"} or status == 416:
                headers = {"Accept-Ranges": "bytes"}
                try:
                    head = client.head_object(Bucket=self._bucket, Key=key)
                    total = head.get("ContentLength")
                    if total is not None:
                        headers["Content-Range"] = f"bytes */{total}"
                except Exception:
                    pass
                return ObjectStream(
                    status_code=416, chunks=iter(()), headers=headers
                )
            raise

        status_code = 206 if response.get("ContentRange") else 200
        headers = _response_headers_from_s3(response)
        body = response["Body"]
        return ObjectStream(
            status_code=status_code,
            chunks=_iter_s3_body(body),
            headers=headers,
        )

    def ping(self) -> None:
        self._get_client().head_bucket(Bucket=self._bucket)


_storage_override: ObjectStorage | None = None
_cached_s3_storage: S3ObjectStorage | None = None
_storage_lock = threading.Lock()


def set_object_storage(storage: ObjectStorage | None) -> None:
    """Override the process object storage (used by tests)."""
    global _storage_override, _cached_s3_storage
    with _storage_lock:
        _storage_override = storage
        _cached_s3_storage = None


def get_object_storage() -> ObjectStorage:
    """Return the configured object storage backend."""
    global _cached_s3_storage
    with _storage_lock:
        if _storage_override is not None:
            return _storage_override
        backend = settings.storage_backend.lower()
        if backend == "local":
            return LocalObjectStorage()
        if backend == "s3":
            if _cached_s3_storage is None:
                _cached_s3_storage = S3ObjectStorage(
                    bucket=settings.s3_bucket,
                    endpoint_url=settings.s3_endpoint_url,
                    region=settings.s3_region,
                    access_key_id=settings.s3_access_key_id,
                    secret_access_key=settings.s3_secret_access_key,
                    prefix=settings.s3_prefix,
                    force_path_style=settings.s3_force_path_style,
                )
            return _cached_s3_storage
        raise ValueError(
            f"Unsupported BOOKIFY_STORAGE_BACKEND: {settings.storage_backend!r}. "
            "Expected 'local' or 's3'."
        )
