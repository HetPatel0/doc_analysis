# Deploying Bookify

Stateless $0/mo production topology (no credit card required to start, scales
horizontally without code changes):

| Piece | Host | Root directory | Free tier |
|---|---|---|---|
| Frontend (Next.js 16, Node 22) | **Vercel Hobby** | `apps/frontend` | 100 GB bandwidth, 60s function duration |
| Backend (FastAPI, Docker) | **Render Free** | `apps/backend` | 512 MB RAM, sleeps after 15 min idle |
| Database + vectors (`pgvector`) | **Neon Free** | — | 1 GB Postgres + `pgvector` HNSW |
| File storage (S3-compatible) | **Supabase Storage** | — | 1 GB private bucket (env-only swap to R2/S3) |

The frontend owns auth, guest limits, document rows, and messages. The backend
owns original uploads (in S3-compatible object storage), the vector index
(Postgres + `pgvector`), and generation. They talk over `BACKEND_API_URL` with a
shared `X-Bookify-Secret` header. Both services use the same Neon database; the
backend only touches `document_index` and `document_chunk`.

## Backend (Render Free — Docker)

A root [`render.yaml`](./render.yaml) Blueprint is included for one-click setup:

- **Runtime:** Docker (`apps/backend/Dockerfile`, slim Python 3.11, non-root user)
- **Root directory:** `apps/backend`
- **Plan:** `free` (512 MB RAM; sleeps after 15 min idle, wakes on next request)
- **Start:** `CMD ["bash", "start_prod.sh"]` (binds `0.0.0.0:$PORT`, honours `X-Forwarded-*`)
- **Health check:** `GET /health` → `{"status":"ok"}` (`GET /health/ready` checks Postgres)

### Environment

| Variable | Required | Default / Notes |
|---|---|---|
| `BOOKIFY_ENV` | yes | `production` (enables fail-fast validation in `lifespan`) |
| `BOOKIFY_STORE` | yes | `postgres` (`memory` is for DB-less local runs/tests) |
| `BOOKIFY_STORAGE_BACKEND` | yes | `s3` (`local` is for dev/tests) |
| `BOOKIFY_WARM_ON_STARTUP` | yes | `false` on Render Free (fits comfortably in 512 MB RAM) |
| `BOOKIFY_MAX_UPLOAD_MB` | yes | `4` (keeps uploads under Vercel Hobby's 4.5 MB request body limit) |
| `MISTRAL_API_KEY` | yes | Embeddings fail without it; Mistral OCR uses it too |
| `MISTRAL_MODEL` | yes | `open-mistral-nemo` (works on free/current plans) |
| `BOOKIFY_API_SECRET` | yes | Random 32+ chars; must equal Vercel's `BACKEND_API_SECRET` |
| `CORS_ORIGINS` | yes | Your Vercel URL(s), comma-separated (no trailing slash) |
| `DATABASE_URL` | yes | Same Neon pooled connection string as Vercel |
| `S3_ENDPOINT_URL` | yes (non-AWS) | Supabase: `https://<project-ref>.storage.supabase.co/storage/v1/s3` |
| `S3_REGION` | yes | Supabase: project region (e.g. `us-east-1`, `ap-south-1`). R2: `auto` |
| `S3_BUCKET` | yes | Private bucket name (e.g. `bookify-uploads`) |
| `S3_ACCESS_KEY_ID` | yes | S3 access key ID |
| `S3_SECRET_ACCESS_KEY` | yes | S3 secret access key |
| `S3_PREFIX` | no | Optional key prefix inside the bucket (e.g. `prod`) |
| `S3_FORCE_PATH_STYLE` | no | `true` (required by Supabase Storage; works with R2/AWS) |
| `RAG_EMBEDDING_DIM` | no | Default `1024` (`mistral-embed`); changing it requires a reindex |
| `RAG_EMBEDDING_BATCH_SIZE` | no | Chunks per embedding call; default `64` |
| `RAG_*` | no | Chunking (`RAG_CHUNK_STRATEGY=recursive` default, `semantic` opt-in), size/overlap, fetch-k, top-k. Switching chunk strategy requires a reindex |
| `OCR_PROVIDER` | no | `auto` (default; uses Mistral OCR when tesseract isn't installed), `mistral`, `tesseract`, `off` |
| `OCR_MAX_PAGES` | no | Cost guard; default `40` |
| `BOOKIFY_URL_IMPORT` | no | Enables URL import; default `true`. Requires outbound HTTPS |
| `BOOKIFY_URL_IMPORT_TIMEOUT` | no | Fetch timeout in seconds; default `10` |
| `BOOKIFY_URL_IMPORT_MAX_REDIRECTS` | no | Redirects followed per import; default `3` |
| `BOOKIFY_URL_IMPORT_MAX_MB` | no | Downloaded page size cap; default `5` |
| `BOOKIFY_INDEX_STALE_SECONDS` | no | Documents stuck in `queued`/`indexing` longer than this are `stalled`; default `900` |
| `BOOKIFY_INDEX_AUTO_RETRY` | no | Watchdog auto-retry; default `true` |
| `BOOKIFY_INDEX_MAX_ATTEMPTS` | no | Max retry attempts before marking failed; default `3` |
| `BOOKIFY_INDEX_WATCHDOG_INTERVAL_SECONDS` | no | Watchdog sweep interval; default `60` |
| `SENTRY_DSN` | no | Blank disables error reporting |
| `BOOKIFY_LOG_LEVEL` | no | `DEBUG`, `INFO`, `WARNING`, `ERROR`; default `INFO` |
| `BOOKIFY_LOG_FORMAT` | no | `json` (default, structured) or `text` |

### State: Neon for vectors, S3-compatible bucket for uploads

The backend container is completely stateless — no persistent disk or volume is
required:

```
Neon: document_index          <- status, source_kind/mime_type, chunk count, insights
Neon: document_chunk          <- chunk text + vector(1024) embedding, HNSW cosine index
S3:   [<prefix>/]uploads/<document_id>-<name>  <- original PDF/DOCX/TXT/MD/URL files
```

- `GET /documents/{id}/file` streams directly from S3 with `Range` / `If-Range`
  forwarding (`200` / `206` / `416`) so PDF.js byte-range loading works smoothly.
- Indexing and `?view=text` download the object into a temporary file via
  `ObjectStorage.materialize()` and always delete it on exit.
- The backend fails fast in `lifespan` (`settings.validate_production_config()`)
  if `BOOKIFY_STORAGE_BACKEND=s3` is missing credentials or
  `BOOKIFY_ENV=production` is missing `BOOKIFY_API_SECRET`.

### Migrating storage later (Supabase → Cloudflare R2 / AWS S3, zero code changes)

All providers use the same key layout (`[<prefix>/]uploads/<document_id>-<name>`).
To move from Supabase Storage to Cloudflare R2 (10 GB free, $0 egress) or AWS S3:

1. Create a private bucket in R2 or AWS S3.
2. Copy existing objects verbatim preserving keys (e.g. with `rclone sync` or
   `aws s3 sync` between the two S3 endpoints).
3. Update these 5 environment variables on Render and redeploy:

| Env var | Supabase Storage | Cloudflare R2 | AWS S3 |
|---|---|---|---|
| `S3_ENDPOINT_URL` | `https://<ref>.storage.supabase.co/storage/v1/s3` | `https://<account-id>.r2.cloudflarestorage.com` | *(blank)* |
| `S3_REGION` | project region (e.g. `us-east-1`) | `auto` | bucket region (e.g. `us-east-1`) |
| `S3_BUCKET` | `bookify-uploads` | `bookify-uploads` | `bookify-uploads` |
| `S3_ACCESS_KEY_ID` | Supabase S3 key ID | R2 access key ID | AWS access key ID |
| `S3_SECRET_ACCESS_KEY` | Supabase S3 secret | R2 secret access key | AWS secret access key |

4. Run `scripts/data_safety_check.py` against the new bucket to verify every
   document resolves cleanly.

### OCR

- Default (`OCR_PROVIDER=auto`) uses **tesseract** when `tesseract` +
  `poppler-utils` are installed, otherwise **Mistral OCR** via `MISTRAL_API_KEY`.
  The slim Docker image omits tesseract to keep memory/size low on Render Free.
- `OCR_MAX_PAGES` caps both engines; raise it deliberately for long scans.
- OCR only runs when the text layer is thinner than
  `OCR_MIN_CHARS_PER_PAGE × pages`, so normal PDFs are unaffected.

### URL import

`POST /import/url` fetches a single page with DNS + redirect SSRF guards,
follows at most `BOOKIFY_URL_IMPORT_MAX_REDIRECTS`, and caps the download at
`BOOKIFY_URL_IMPORT_MAX_MB`. Only HTML and plain text are accepted; the
extracted text is stored in the bucket as a `.txt` object with
`source_kind="url"`. Set `BOOKIFY_URL_IMPORT=false` to disable.

## Frontend (Vercel Hobby)

- **Root directory:** `apps/frontend`
- **Build:** `npm run build` (runs `prebuild` to copy the PDF worker)
- **Node:** 22
- Streaming/upload/import routes export `export const maxDuration = 60;` for
  cold starts on Render Free and SSE responses.
- `lib/auth.ts` fails fast at runtime if `BETTER_AUTH_SECRET` is missing in
  production (skipped during `phase-production-build`).

| Variable | Required | Notes |
|---|---|---|
| `DATABASE_URL` | yes | Neon pooled connection string |
| `BETTER_AUTH_SECRET` | yes | 32+ chars, different from `BOOKIFY_API_SECRET` |
| `BETTER_AUTH_URL` | yes | Public Vercel URL (no trailing slash) |
| `BETTER_AUTH_ALLOWED_HOSTS` | yes | Comma-separated hostnames (e.g. `bookify.vercel.app`) |
| `BETTER_AUTH_TRUSTED_ORIGINS` | yes | Comma-separated origins (e.g. `https://bookify.vercel.app`) |
| `BACKEND_API_URL` | yes | Render service URL (e.g. `https://bookify-api.onrender.com`), no trailing slash |
| `BACKEND_API_SECRET` | yes | Exact match for Render's `BOOKIFY_API_SECRET` |
| `NEXT_PUBLIC_APP_URL` | yes | Public Vercel URL |
| `NEXT_PUBLIC_MAX_UPLOAD_MB` | yes | `4` (must match Render's `BOOKIFY_MAX_UPLOAD_MB` and stay under Vercel's 4.5 MB body cap) |
| `NEXT_PUBLIC_SENTRY_DSN` / `SENTRY_*` | no | Blank disables Sentry |

## Database (Neon Free)

Drizzle migrations live in `apps/frontend/drizzle/` (`0000`–`0003`). Apply with:

```bash
cd apps/frontend
DATABASE_URL="postgresql://...neon.tech/neondb?sslmode=require" bun run db:push
```

To dry-run migrations before production, point `DATABASE_URL` at a temporary
Neon branch and run `bun run db:push` followed by `data_safety_check.py`.

The backend's own tables (`document_index`, `document_chunk`), the `vector`
extension, and the HNSW index are created automatically on first connection by
`app/services/store.py`. The Neon owner role can run `create extension vector`.

## Data safety: backup, restore, and rollback

### What lives where

| Data | Location | Rebuildable? |
|---|---|---|
| Workspace rows, chat messages, usage, auth | Neon (`document`, `message`, `usage_subject`, auth tables) | No — backed up by Neon |
| Index status, chunks, embeddings | Neon (`document_index`, `document_chunk`) | Derived from uploads + `MISTRAL_API_KEY` |
| Original uploads and URL-import text | S3-compatible bucket (`[<prefix>/]uploads/`) | No — enable bucket versioning/backups |

Treat the Neon branch and the S3 bucket as one backup pair.

### Verify consistency (S3 or local copy)

When `BOOKIFY_STORAGE_BACKEND=s3` and the `S3_*` vars are set, the script checks
the bucket directly via `ObjectStorage.list_uploads()`:

```bash
cd apps/backend
.venv/bin/python scripts/data_safety_check.py
```

To check a restored Neon branch against a local backup copy instead:

```bash
cd apps/backend
.venv/bin/python scripts/data_safety_check.py \
  --database-url "postgresql://...neon.tech/neondb?sslmode=require" \
  --uploads-dir /tmp/bookify-uploads-copy
```

Exit `0` means zero errors (`--json` prints machine-readable output).

### Confirm deletion

```bash
cd apps/backend
.venv/bin/python scripts/data_safety_check.py --document-id <uuid>
```

### Rollback

1. **Frontend (Vercel):** promote the previous deployment (instant rollback).
   Current Drizzle migrations are additive.
2. **Backend (Render):** redeploy the previous deploy from the Render dashboard.
   Because storage lives in Neon + S3, both versions share identical state.
3. **Database:** restore to a new Neon branch at the target timestamp, verify
   with `data_safety_check.py`, then swap `DATABASE_URL` on Vercel and Render.
4. **Secret mismatch:** rotate `BOOKIFY_API_SECRET` (Render) and
   `BACKEND_API_SECRET` (Vercel) together.

## Deploy checklist

1. Create **Supabase** project → create private bucket `bookify-uploads` → copy
   S3 endpoint URL, region, access key ID, and secret access key.
2. Create **Neon** project → copy pooled `DATABASE_URL`.
3. Run `bun run db:push` from `apps/frontend` against Neon.
4. Deploy **Render** Blueprint from `render.yaml` → fill in `sync: false` env
   vars (`CORS_ORIGINS` can be updated after Vercel assigns its domain).
5. Deploy **Vercel** with root directory `apps/frontend` → set env vars → copy
   the production URL back into Render's `CORS_ORIGINS`.
6. Smoke test:
   - `GET https://<render-url>/health` → `{"status":"ok"}`
   - `GET https://<render-url>/health/ready` → `{"status":"ready"}`
   - `curl -H "X-Bookify-Secret: wrong" https://<render-url>/documents/x` → `401`
   - Upload a PDF (`< 4 MB`) → `queued → indexing → ready`, viewer loads with
     byte-range requests, citations jump and highlight.
   - Ask a question → tokens stream cleanly (even after waking Render).
   - Import `https://example.com` → becomes a text document; `http://127.0.0.1`
     is rejected.
   - Delete the test document and verify with
     `scripts/data_safety_check.py --document-id <uuid>`.

## Observability & Alerting

### Request correlation (`X-Request-ID`)

Every Next.js API route wrapped with `withWorkspaceRoute` resolves or generates
`X-Request-ID`, forwards it on `backendClient` requests, and echoes it back.
FastAPI middleware propagates `X-Request-ID` through logs and Sentry scope.

### Structured logs

Backend logs default to single-line JSON (`BOOKIFY_LOG_FORMAT=json`). Key events:

| Event | Level | Meaning |
|---|---|---|
| `http_request` | `INFO` / `WARNING` / `ERROR` (`DEBUG` for `/health`) | Completed HTTP request |
| `http_request_error` | `ERROR` | Unhandled exception |
| `document_queued` | `INFO` | Upload or URL import accepted |
| `document_ready` | `INFO` | Indexing finished |
| `document_failed` | `ERROR` | Indexing failed |
| `document_stalled` | `INFO` | Watchdog auto-retried a stalled document |
| `document_max_attempts_exceeded` | `WARNING` (+ Sentry `error`) | Max retries hit |
| `document_stalled_file_missing` | `WARNING` (+ Sentry `warning`) | Object missing in bucket |
| `chat_retrieval` | `INFO` | Hybrid retrieval completed |

## CI and evals

- `.github/workflows/ci.yml` runs on every push/PR: backend `ruff` + `pytest`,
  frontend `tsc` + `eslint` + `next build`. Everything is offline.
- `.github/workflows/rag-eval.yml` is manual (`workflow_dispatch`) and needs
  `MISTRAL_API_KEY`.

## Scaling roadmap

When traffic outgrows the $0/mo tier, each upgrade is isolated and incremental:

1. **Always-on backend:** upgrade Render Free → Starter ($7/mo) to eliminate
   15-min idle cold starts and raise RAM above 512 MB.
2. **Storage egress & quota:** swap 5 env vars to **Cloudflare R2** (10 GB free,
   $0 egress) or **AWS S3**.
3. **Distributed rate limiting:** add **Upstash Redis** for cross-instance rate
   limits and shared file-metadata caching.
4. **Direct browser-to-S3 uploads (F05):** issue presigned `PUT` URLs to bypass
   Vercel Hobby's 4.5 MB request body limit and raise `MAX_UPLOAD_MB` back to
   20–50 MB.
5. **Dedicated background worker:** move indexing + watchdog out of FastAPI
   `BackgroundTasks` into a worker process consuming a durable queue (Redis /
   Postgres `SKIP LOCKED`) so multiple API replicas can scale freely.
