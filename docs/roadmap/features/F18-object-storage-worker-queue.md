# F18 — Cloudflare R2 / S3 Storage + Decoupled Index Worker

| Field | Value |
|---|---|
| **Status** | `planned` |
| **Track** | Formats & Scale |
| **Wave** | Wave 3 (Phase 5 Scale Foundation) |
| **Effort** | M (1–2 weeks) |
| **Impact** | 4/5 |
| **Mistral-Only** | No (adds S3-compatible object store such as Cloudflare R2 — standard infra) |
| **Prerequisites** | `PLAN.md` Phase 4.9 / 4.10 complete; unblocks [F14](./F14-audio-overviews-voxtral-tts.md) MP3 caching |
| **Related Audit** | [Audit #6](../code-audit.md#6-reloaded-messages-lose-structured-citation--source_kind-metadata-medium) & Local Storage note |

## Problem & Market Validation
Bookify currently writes uploaded files to local disk inside Railway (`apps/backend/app/services/documents.py:170, 206, 264`). That creates three bottlenecks as usage grows:
1. FastAPI cannot scale horizontally across multiple replicas (replica B cannot read files saved on replica A's disk).
2. Large PDF Range requests proxy bytes through Railway → Vercel → browser.
3. Future generated artifacts (`F14` Audio Overview MP3s, exported study packs) need durable, zero-egress object storage (e.g., Cloudflare R2).

Also, the frontend `document` table lacks a `source_kind` column, forcing filename-based fallback guesses.

## Current Codebase Reality
- `apps/backend/app/services/documents.py`: `find_uploaded_file()` globs `settings.uploads_dir` on local filesystem; `index_document()` runs inside FastAPI `BackgroundTasks` (same process as HTTP serving).
- `apps/frontend/app/api/documents/[documentId]/file/route.ts`: proxies `Range` / `If-Range` requests through Next.js/Vercel to FastAPI.
- `apps/frontend/lib/db/schema/app.ts:49`: `documents` table has no `source_kind` column.

## Detailed Design

### 1. `ObjectStore` Protocol (`apps/backend/app/services/object_store.py` — new)
- Interface: `put_bytes(key, data, content_type)`, `get_bytes(key)`, `presign_get_url(key, expires_in=300)`, `delete_prefix(prefix)`, `exists(key)`.
- Implementations:
  - `LocalObjectStore` — default for dev & offline `pytest` (keeps `bash scripts/test.sh` 100% network-free!).
  - `S3ObjectStore` (`boto3`) — compatible with Cloudflare R2, AWS S3, MinIO, Backblaze B2 via env vars (`BOOKIFY_OBJECT_STORE=local|s3`, `S3_ENDPOINT_URL`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_REGION`).
- Store `object_key` on `document_index` (backfill existing files via a small one-time migration script `scripts/migrate_uploads_to_s3.py`).

### 2. Direct Presigned Range Serving
- For `S3ObjectStore`, `/documents/{id}/file?view=raw` can return a short-lived presigned URL (`302` or JSON `{ url }`) so PDF.js streams byte ranges **directly from Cloudflare R2 edge CDN**, slashing Vercel & Railway bandwidth and speeding up first-page PDF load!
- Keep `Cache-Control: private` and verify ownership in Next.js *before* issuing the presigned URL.
- Configure R2/S3 CORS strictly to allowed frontend origins (`CORS_ORIGINS`).

### 3. Decoupled Indexing Worker (Incremental)
- Move heavy parsing/OCR/embedding/audio jobs out of FastAPI `BackgroundTasks` into a lightweight Postgres-backed job table (`index_job`: `id`, `document_id`, `kind`, `status`, `attempts`, `locked_by`, `run_after`, `last_error`) polled using `SELECT ... FOR UPDATE SKIP LOCKED` by a separate Railway worker process (same codebase, different start command!).
- Zero Redis/Celery needed — stays 100% on Neon Postgres!
- Guarantees clean crash recovery, horizontal worker scaling, and isolates CPU/memory spikes during OCR from live chat SSE latency.

### 4. Schema Parity Fix
- Add `source_kind text not null default 'pdf'` to Drizzle `documents` table (`apps/frontend/lib/db/schema/app.ts:49`) so workspace snapshots no longer guess format from extensions.

## Edge Cases & Failure Modes
- **Dual-read migration window:** During rollout, fall back to `find_uploaded_file()` if `object_key IS NULL` so zero existing documents break.
- **Delete consistency:** Mark DB row deleted first (or keep existing tombstone), delete `object_key` in S3/R2, and log/alert orphaned keys for periodic cleanup.
- **CORS preflight on Range headers:** Ensure R2 bucket CORS allows `GET`, `HEAD`, `Range`, `If-Range`, and exposes `Accept-Ranges`, `Content-Range`, `Content-Length`, `ETag`.

## Files to Touch
- `apps/backend/app/config.py`
- `apps/backend/app/services/object_store.py` (new)
- `apps/backend/app/services/documents.py`
- `apps/backend/app/services/store.py` (`object_key`, optional `index_job` table)
- `apps/backend/app/routers/documents.py`
- `apps/backend/scripts/migrate_uploads_to_s3.py` (new)
- `apps/backend/worker.py` (new entrypoint for standalone worker)
- `apps/frontend/lib/db/schema/app.ts` (`source_kind`)
- `apps/frontend/app/api/documents/[documentId]/file/route.ts`
- `DEPLOY.md` (env matrix + CORS + worker process)

## Acceptance Criteria
- [ ] Offline `pytest` continues running cleanly on `LocalObjectStore` with zero external creds.
- [ ] Switching `BOOKIFY_OBJECT_STORE=s3` uploads, presigns Range-capable PDFs, serves `/file?view=text`, and deletes objects cleanly.
- [ ] Standalone worker claims queued jobs via `SKIP LOCKED`; killing the worker mid-job lets another worker recover safely without duplicate chunks.
- [ ] Drizzle `documents` table stores authoritative `source_kind`.
- [ ] `DEPLOY.md` documents the full R2/S3 env matrix, CORS policy, and migration script.

## Cost & Risk Notes
- Cloudflare R2 has generous free tier and **$0 egress** — typically cheaper than expanding Railway persistent volumes.
- Keep `index_job` worker deployment optional at first (can run embedded thread in dev, separate service in prod).
