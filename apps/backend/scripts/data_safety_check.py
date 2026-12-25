#!/usr/bin/env python3
"""Phase 4.5 data-safety checks for Bookify (read-only).

Verifies that document data stays consistent across every place it lives:

- ``$BOOKIFY_STORAGE_DIR/uploads/<document_id>-*`` original upload files
- ``document_index`` status rows (backend, Postgres)
- ``document_chunk`` chunks + embeddings (backend, Postgres)
- ``document`` workspace rows (frontend, Postgres)
- ``message`` chat rows (frontend, Postgres)

Use it after a Neon restore or on a branch copy, after running
``scripts/reindex_documents.py`` on a copy, or to confirm that deleting a
document removed its file, chunks, and messages:

    .venv/bin/python scripts/data_safety_check.py
    .venv/bin/python scripts/data_safety_check.py \\
        --database-url "$NEON_BRANCH_URL" --uploads-dir /tmp/uploads-copy
    .venv/bin/python scripts/data_safety_check.py --document-id <uuid>

Exit code 0 means no errors (warnings are allowed); 1 means at least one data
safety issue; 2 means missing configuration or an unreachable database.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

BACKEND_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND_ROOT))

UPLOAD_NAME = re.compile(
    r"^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-(.+)$"
)


@dataclass(frozen=True)
class IndexRow:
    status: str
    chunks_indexed: int | None


@dataclass
class Snapshot:
    upload_files: dict[str, list[str]]
    index_rows: dict[str, IndexRow]
    chunk_counts: dict[str, int]
    frontend_document_ids: set[str] | None = None
    message_counts: dict[str, int] | None = None
    vector_extension: bool = True
    backend_tables_present: bool = True
    message_table_present: bool = True


@dataclass(frozen=True)
class Issue:
    severity: str
    code: str
    message: str
    document_id: str | None = None


def scan_upload_files(uploads_dir: Path) -> dict[str, list[str]]:
    """Group upload files by their document id."""
    files: dict[str, list[str]] = {}
    for path in sorted(uploads_dir.iterdir()):
        if not path.is_file():
            continue
        match = UPLOAD_NAME.match(path.name)
        if match is None:
            continue
        files.setdefault(match.group(1), []).append(path.name)
    return files


def check_snapshot(snapshot: Snapshot) -> list[Issue]:
    """Return every consistency issue found in ``snapshot``."""
    issues: list[Issue] = []
    if not snapshot.vector_extension:
        issues.append(
            Issue(
                "error",
                "missing_vector_extension",
                "The pgvector `vector` extension is not installed in this database.",
            )
        )
    if not snapshot.backend_tables_present:
        issues.append(
            Issue(
                "error",
                "missing_backend_tables",
                "document_index/document_chunk tables are missing; restore the "
                "database or run a backend request to recreate them.",
            )
        )
    if (
        snapshot.frontend_document_ids is not None
        and not snapshot.message_table_present
    ):
        issues.append(
            Issue(
                "warning",
                "missing_message_table",
                "The frontend `message` table is missing; apply Drizzle migrations.",
            )
        )

    for document_id, row in sorted(snapshot.index_rows.items()):
        chunks = snapshot.chunk_counts.get(document_id, 0)
        if row.status == "ready" and chunks == 0:
            issues.append(
                Issue(
                    "error",
                    "ready_without_chunks",
                    f"Document {document_id} is ready but has no document_chunk rows.",
                    document_id,
                )
            )
        if row.chunks_indexed is not None and row.chunks_indexed != chunks:
            issues.append(
                Issue(
                    "warning",
                    "chunk_count_mismatch",
                    f"Document {document_id} reports chunks_indexed="
                    f"{row.chunks_indexed} but document_chunk has {chunks} rows.",
                    document_id,
                )
            )
        uploads = snapshot.upload_files.get(document_id, [])
        if not uploads:
            issues.append(
                Issue(
                    "error",
                    "missing_upload_file",
                    f"Document {document_id} has an index row but no upload file "
                    "in uploads/.",
                    document_id,
                )
            )
        elif len(uploads) > 1:
            issues.append(
                Issue(
                    "warning",
                    "multiple_upload_files",
                    f"Document {document_id} has {len(uploads)} upload files: "
                    f"{', '.join(uploads)}.",
                    document_id,
                )
            )
        if (
            snapshot.frontend_document_ids is not None
            and document_id not in snapshot.frontend_document_ids
        ):
            issues.append(
                Issue(
                    "warning",
                    "index_row_without_workspace_document",
                    f"Document {document_id} exists in the backend index but not "
                    "in the frontend `document` table.",
                    document_id,
                )
            )

    for document_id, count in sorted(snapshot.chunk_counts.items()):
        if count and document_id not in snapshot.index_rows:
            issues.append(
                Issue(
                    "error",
                    "orphan_chunks",
                    f"Found {count} document_chunk rows for missing document "
                    f"{document_id}.",
                    document_id,
                )
            )

    for document_id, files in sorted(snapshot.upload_files.items()):
        if document_id not in snapshot.index_rows:
            issues.append(
                Issue(
                    "error",
                    "orphan_upload_file",
                    f"Upload file(s) {', '.join(files)} exist for missing "
                    f"document {document_id}.",
                    document_id,
                )
            )

    if snapshot.frontend_document_ids is not None:
        for document_id in sorted(snapshot.frontend_document_ids):
            if document_id not in snapshot.index_rows:
                issues.append(
                    Issue(
                        "error",
                        "workspace_document_without_index_row",
                        f"Workspace document {document_id} has no row in "
                        "document_index.",
                        document_id,
                    )
                )

    if (
        snapshot.frontend_document_ids is not None
        and snapshot.message_counts is not None
    ):
        for document_id, count in sorted(snapshot.message_counts.items()):
            if count and document_id not in snapshot.frontend_document_ids:
                issues.append(
                    Issue(
                        "error",
                        "orphan_messages",
                        f"Found {count} message rows for deleted/missing document "
                        f"{document_id}.",
                        document_id,
                    )
                )

    return issues


def check_deleted_document(document_id: str, snapshot: Snapshot) -> list[Issue]:
    """Return every trace of ``document_id`` that survived deletion."""
    issues: list[Issue] = []
    files = snapshot.upload_files.get(document_id)
    if files:
        issues.append(
            Issue(
                "error",
                "deleted_document_upload_remains",
                f"Deleted document {document_id} still has upload file(s): "
                f"{', '.join(files)}.",
                document_id,
            )
        )
    if document_id in snapshot.index_rows:
        issues.append(
            Issue(
                "error",
                "deleted_document_index_remains",
                f"Deleted document {document_id} still has a document_index row.",
                document_id,
            )
        )
    chunks = snapshot.chunk_counts.get(document_id, 0)
    if chunks:
        issues.append(
            Issue(
                "error",
                "deleted_document_chunks_remain",
                f"Deleted document {document_id} still has {chunks} "
                "document_chunk rows.",
                document_id,
            )
        )
    if (
        snapshot.frontend_document_ids is not None
        and document_id in snapshot.frontend_document_ids
    ):
        issues.append(
            Issue(
                "error",
                "deleted_document_workspace_row_remains",
                f"Deleted document {document_id} still has a frontend document row.",
                document_id,
            )
        )
    messages = (snapshot.message_counts or {}).get(document_id, 0)
    if messages:
        issues.append(
            Issue(
                "error",
                "deleted_document_messages_remain",
                f"Deleted document {document_id} still has {messages} message rows.",
                document_id,
            )
        )
    return issues


def collect_snapshot(
    conn: Any,
    uploads_dir: Path | None = None,
    *,
    upload_files: dict[str, list[str]] | None = None,
) -> Snapshot:
    """Read the current state of every store using a psycopg connection."""
    cur = conn.cursor()
    cur.execute("select exists(select 1 from pg_extension where extname = 'vector')")
    vector_row = cur.fetchone()
    vector_extension = bool(vector_row and vector_row[0])
    cur.execute(
        "select to_regclass('document_index') is not null, "
        "to_regclass('document_chunk') is not null, "
        "to_regclass('document') is not null, "
        "to_regclass('message') is not null"
    )
    row = cur.fetchone() or (False, False, False, False)
    has_index, has_chunks, has_documents, has_messages = (
        bool(value) for value in row
    )

    index_rows: dict[str, IndexRow] = {}
    chunk_counts: dict[str, int] = {}
    frontend_document_ids: set[str] | None = None
    message_counts: dict[str, int] | None = None

    if has_index:
        cur.execute("select document_id, status, chunks_indexed from document_index")
        for document_id, status, chunks_indexed in cur.fetchall():
            index_rows[str(document_id)] = IndexRow(str(status), chunks_indexed)
    if has_chunks:
        cur.execute(
            "select document_id, count(*) from document_chunk group by document_id"
        )
        chunk_counts = {str(doc_id): int(count) for doc_id, count in cur.fetchall()}
    if has_documents:
        cur.execute('select document_id from "document"')
        frontend_document_ids = {str(row[0]) for row in cur.fetchall()}
    if has_messages:
        cur.execute("select document_id, count(*) from message group by document_id")
        message_counts = {str(doc_id): int(count) for doc_id, count in cur.fetchall()}

    resolved_uploads = (
        upload_files
        if upload_files is not None
        else scan_upload_files(uploads_dir)
        if uploads_dir is not None
        else {}
    )
    return Snapshot(
        upload_files=resolved_uploads,
        index_rows=index_rows,
        chunk_counts=chunk_counts,
        frontend_document_ids=frontend_document_ids,
        message_counts=message_counts,
        vector_extension=vector_extension,
        backend_tables_present=has_index and has_chunks,
        message_table_present=has_messages,
    )


def describe_database_url(database_url: str) -> str:
    """Describe a database URL without leaking credentials."""
    parsed = urlsplit(database_url)
    host = parsed.hostname or "?"
    if parsed.port:
        host = f"{host}:{parsed.port}"
    database = parsed.path.lstrip("/") or "?"
    return f"{host}/{database}"


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--database-url",
        default=None,
        help="override DATABASE_URL, e.g. a Neon branch or restored copy",
    )
    parser.add_argument(
        "--uploads-dir",
        default=None,
        help="override the uploads directory, e.g. a copied volume",
    )
    parser.add_argument(
        "--document-id",
        default=None,
        help="assert this document was fully deleted (no file/chunks/messages/rows)",
    )
    parser.add_argument("--json", action="store_true", help="print JSON report")
    return parser.parse_args(argv)


def print_report(
    snapshot: Snapshot,
    issues: list[Issue],
    document_id: str | None,
    *,
    as_json: bool,
) -> None:
    errors = [issue for issue in issues if issue.severity == "error"]
    warnings = [issue for issue in issues if issue.severity == "warning"]
    if as_json:
        print(
            json.dumps(
                {
                    "ok": not errors,
                    "document_id": document_id,
                    "counts": {
                        "upload_files": sum(
                            len(files) for files in snapshot.upload_files.values()
                        ),
                        "index_rows": len(snapshot.index_rows),
                        "chunk_rows": sum(snapshot.chunk_counts.values()),
                        "frontend_documents": (
                            len(snapshot.frontend_document_ids)
                            if snapshot.frontend_document_ids is not None
                            else None
                        ),
                        "messages": sum(
                            (snapshot.message_counts or {}).values()
                        ),
                    },
                    "errors": [asdict(issue) for issue in errors],
                    "warnings": [asdict(issue) for issue in warnings],
                },
                indent=2,
            )
        )
        return

    print(
        "Counts: "
        f"upload_files={sum(len(files) for files in snapshot.upload_files.values())} "
        f"index_rows={len(snapshot.index_rows)} "
        f"chunk_rows={sum(snapshot.chunk_counts.values())}"
    )
    if snapshot.frontend_document_ids is None:
        print(
            "Frontend tables not found (backend-only copy); skipping "
            "document/message checks."
        )
    else:
        print(
            "Frontend: "
            f"documents={len(snapshot.frontend_document_ids)} "
            f"messages={sum((snapshot.message_counts or {}).values())}"
        )
    for issue in [*errors, *warnings]:
        print(f"{issue.severity.upper()} {issue.code}: {issue.message}")
    if errors:
        print(f"FAILED: {len(errors)} error(s), {len(warnings)} warning(s).")
    else:
        print(f"OK: no data safety errors ({len(warnings)} warning(s)).")


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)

    from dotenv import dotenv_values

    for key, value in dotenv_values(BACKEND_ROOT / ".env").items():
        if value is not None:
            os.environ.setdefault(key, value)

    from app.config import settings
    from app.services.object_storage import get_object_storage

    database_url = args.database_url or settings.database_url
    if not database_url:
        print("DATABASE_URL is not set.", file=sys.stderr)
        return 2

    use_s3 = not args.uploads_dir and settings.storage_backend == "s3"
    uploads_dir: Path | None = None
    upload_files: dict[str, list[str]] | None = None
    if use_s3:
        prefix = f"{settings.s3_prefix}/" if settings.s3_prefix else ""
        uploads_label = f"s3://{settings.s3_bucket}/{prefix}uploads/"
        if not args.json:
            print(
                f"Target: database={describe_database_url(database_url)} "
                f"uploads={uploads_label}"
            )
        try:
            upload_files = get_object_storage().list_uploads()
        except Exception as exc:
            print(f"Could not list S3 uploads: {exc}", file=sys.stderr)
            return 2
    else:
        uploads_dir = (
            Path(args.uploads_dir).expanduser().resolve()
            if args.uploads_dir
            else settings.uploads_dir
        )
        if not uploads_dir.is_dir():
            print(
                f"Uploads directory does not exist: {uploads_dir}",
                file=sys.stderr,
            )
            return 2
        if not args.json:
            print(
                f"Target: database={describe_database_url(database_url)} "
                f"uploads={uploads_dir}"
            )

    try:
        import psycopg

        with psycopg.connect(
            database_url, prepare_threshold=None, connect_timeout=15
        ) as conn:
            snapshot = collect_snapshot(conn, uploads_dir, upload_files=upload_files)
    except Exception as exc:
        print(f"Could not check database: {exc}", file=sys.stderr)
        return 2

    issues = (
        check_deleted_document(args.document_id, snapshot)
        if args.document_id
        else check_snapshot(snapshot)
    )
    print_report(snapshot, issues, args.document_id, as_json=args.json)
    return 1 if any(issue.severity == "error" for issue in issues) else 0


if __name__ == "__main__":
    sys.exit(main())
