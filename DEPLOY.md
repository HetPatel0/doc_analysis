# Deploying Bookify

Topology:

| Piece | Host | Root directory |
|---|---|---|
| Frontend (Next.js 16) | Vercel | `apps/frontend` |
| Backend (FastAPI) | Railway | `apps/backend` |
| Database (Postgres) | Neon | — |

The frontend owns auth, guest limits, document rows, and messages. The backend
owns document files, the vector index (Postgres + pgvector), and generation. They
talk over `BACKEND_API_URL` with a shared secret header. Both services use the
same Neon database; the backend only touches `document_index` and
`document_chunk`.

## Backend (Railway)

- **Root directory:** `apps/backend`
- **Install:** `pip install -r requirements.txt` (do not install `requirements-dev.txt`)
- **Start:** `bash start_prod.sh`
- **Health check:** `GET /health` → `{"status":"ok"}`

`start_prod.sh` uses `apps/backend/.venv/bin/python` when it exists and falls
back to `python3` (containers, Railway). It binds `0.0.0.0:$PORT` and honours
`X-Forwarded-*` from the platform proxy.

### Environment

| Variable | Required | Notes |
|---|---|---|
| `MISTRAL_API_KEY` | yes | Embeddings fail without it; OCR uses it too |
| `MISTRAL_MODEL` | yes | `open-mistral-nemo` works on the current plan; `mistral-small`/`medium` return `x-ratelimit-limit-req-minute: 0` |
| `BOOKIFY_API_SECRET` | yes | Random 32+ chars; must equal the frontend's `BACKEND_API_SECRET` |
| `CORS_ORIGINS` | yes | Your Vercel URL, comma-separated |
| `DATABASE_URL` | yes | Same Neon pooled connection string as the frontend; pgvector store |
| `BOOKIFY_STORAGE_DIR` | yes | Point at a mounted volume, e.g. `/data` (uploads only) |
| `BOOKIFY_MAX_UPLOAD_MB` | no | Default 20; keep in sync with `NEXT_PUBLIC_MAX_UPLOAD_MB` |
| `BOOKIFY_STORE` | no | `postgres` (default) or `memory` for DB-less local runs |
| `RAG_EMBEDDING_DIM` | no | Default 1024 (`mistral-embed`); changing it requires a reindex |
| `RAG_EMBEDDING_BATCH_SIZE` | no | Chunks per embedding call; default 64 |
| `RAG_*` | no | Chunking (`RAG_CHUNK_STRATEGY=recursive` default, `semantic` opt-in), size/overlap, fetch-k, top-k. Switching chunk strategy requires a reindex |
| `OCR_PROVIDER` | no | `auto` (default), `mistral`, `tesseract`, `off` |
| `OCR_MAX_PAGES` | no | Cost guard; default 40 |
| `BOOKIFY_URL_IMPORT` | no | Enables URL import; default `true`. Requires outbound HTTPS |
| `BOOKIFY_URL_IMPORT_TIMEOUT` | no | Fetch timeout in seconds; default 10 |
| `BOOKIFY_URL_IMPORT_MAX_REDIRECTS` | no | Redirects followed per import; default 3 |
| `BOOKIFY_URL_IMPORT_MAX_MB` | no | Downloaded page size cap; default 5 |
| `BOOKIFY_WARM_ON_STARTUP` | no | Warms imports + tiktoken in a background thread; safe to leave enabled because it no longer blocks the health check |
| `BOOKIFY_INDEX_STALE_SECONDS` | no | Documents stuck in `queued`/`indexing` longer than this are `stalled` and retryable; default 900 |
| `BOOKIFY_INDEX_AUTO_RETRY` | no | Automatically re-queue stalled documents via background watchdog; default `true` |
| `BOOKIFY_INDEX_MAX_ATTEMPTS` | no | Max retry attempts before marking a stalled document failed; default 3 |
| `BOOKIFY_INDEX_WATCHDOG_INTERVAL_SECONDS` | no | Watchdog sweep interval in seconds; default 60 |
| `SENTRY_DSN` | no | Blank disables error reporting |
| `BOOKIFY_LOG_LEVEL` | no | Log level (`DEBUG`, `INFO`, `WARNING`, `ERROR`); default `INFO` |
| `BOOKIFY_LOG_FORMAT` | no | `json` (default, structured) or `text` |

### State: Neon for vectors, volume for uploads

Since Phase 3.1 the backend keeps its index in Postgres:

```
Neon: document_index   <- status, source_kind/mime_type, chunk count, insights
Neon: document_chunk   <- chunk text + vector(1024) embedding, HNSW cosine index
$BOOKIFY_STORAGE_DIR/uploads/  <- original PDF/DOCX/TXT/MD files and imported URL text
```

The tables and the `vector` extension are created lazily on first use, so a
fresh database needs no migration step. Additive columns (`source_kind`,
`mime_type`, `start_index`) are added in place on first use. Mount a Railway
volume at `/data` and set `BOOKIFY_STORAGE_DIR=/data` so uploads survive
redeploys; the vector index no longer depends on it.

Documents indexed before 3.1 only exist as Chroma directories on the old
volume. Re-index them from the stored PDFs after deploying:

```bash
cd apps/backend
.venv/bin/python scripts/reindex_documents.py --dry-run   # list
.venv/bin/python scripts/reindex_documents.py             # re-index
```

Until object storage lands (see below), run a single backend replica: two
replicas would write uploads to two different disks behind one load balancer.
Indexing runs as an in-process background task, so the delete-during-index
tombstone and the stalled-document retry assume one backend replica as well.

`/health` is a liveness check; point Railway at `/health/ready` if you want
deploys to wait for the vector store (`select 1`) to answer.

### OCR

- Default (`OCR_PROVIDER=auto`) prefers the **local tesseract** engine when
  `tesseract` + `poppler-utils` are installed, then falls back to **Mistral OCR**
  when `MISTRAL_API_KEY` is set. On Railway without those packages it uses the
  API only, so no build changes are needed.
- To use the free local engine instead, install the binaries in the image
  (`nixpacks.toml` or a Dockerfile):

  ```toml
  [phases.setup]
  aptPkgs = ["tesseract-ocr", "poppler-utils"]
  ```

  then set `OCR_PROVIDER=tesseract`. Budget ~1–3s per page at `OCR_DPI=200`.
- `OCR_MAX_PAGES` caps both engines; raise it deliberately for long scans.
- OCR only runs when the text layer is thinner than
  `OCR_MIN_CHARS_PER_PAGE × pages`, so normal PDFs are unaffected.

### URL import

`POST /import/url` fetches a single page. The backend resolves DNS and rejects
private, loopback, link-local, and metadata addresses (each redirect hop is
re-checked), follows at most `BOOKIFY_URL_IMPORT_MAX_REDIRECTS`, and caps the
download at `BOOKIFY_URL_IMPORT_MAX_MB`. Only HTML and plain text are accepted;
the extracted text is stored as a `.txt` upload with `source_kind="url"` and
indexed like any other document. Railway therefore needs outbound HTTPS. Set
`BOOKIFY_URL_IMPORT=false` to disable the endpoint entirely.

## Frontend (Vercel)

- **Root directory:** `apps/frontend`
- Build: `npm run build` (runs `prebuild` to copy the PDF worker)
- **Node:** 22

| Variable | Required | Notes |
|---|---|---|
| `DATABASE_URL` | yes | Neon pooled connection string |
| `BETTER_AUTH_SECRET` | yes | 32+ chars, different from the backend secret |
| `BETTER_AUTH_URL` | yes | Public app URL |
| `BETTER_AUTH_ALLOWED_HOSTS` | yes | Comma-separated hosts |
| `BETTER_AUTH_TRUSTED_ORIGINS` | yes | Comma-separated origins |
| `BACKEND_API_URL` | yes | Railway service URL, no trailing slash |
| `BACKEND_API_SECRET` | yes | Same value as Railway `BOOKIFY_API_SECRET` |
| `NEXT_PUBLIC_APP_URL` | yes | Public app URL |
| `NEXT_PUBLIC_MAX_UPLOAD_MB` | no | Must match the backend limit |
| `NEXT_PUBLIC_SENTRY_DSN` / `SENTRY_*` | no | Blank disables Sentry |

## Database (Neon)

Drizzle migrations live in `apps/frontend/drizzle/` (`0000`–`0003`). Apply with:

```bash
cd apps/frontend
bun run db:push   # or: npm run db:push
```

To dry-run migrations before production, point `DATABASE_URL` at a scratch
Postgres database or temporary Neon branch (never the primary branch) and run
`bun run db:push` followed by `data_safety_check.py`.

They are additive: `usage_subject.active_document_id`, the `message` table,
`message.citations`, and `document.source_kind`. Run this before deploying a
build that expects them.

The backend's own tables are not Drizzle-managed: `app/services/store.py`
creates `document_index`, `document_chunk`, the `vector` extension and its HNSW
index on first connection. The database user must be allowed to
`create extension vector` (the Neon owner is).

## Data safety: backup, restore, and rollback

### What lives where

| Data | Location | Rebuildable? |
|---|---|---|
| Workspace rows, chat messages, usage, auth | Neon (`document`, `message`, `usage_subject`, auth tables) | No — backed up by Neon |
| Index status, chunks, embeddings | Neon (`document_index`, `document_chunk`) | Derived from uploads + `MISTRAL_API_KEY` |
| Original uploads and URL-import text | Railway volume `$BOOKIFY_STORAGE_DIR/uploads/` | No — copy or snapshot the volume |

The vector index is derived data, but a restored row whose upload file is
missing cannot be previewed or re-indexed. Treat the Neon branch and the
uploads volume as one backup pair: restore them from (or to) the same point in
time. Take a Railway volume snapshot/copy before destructive operations; a
Neon restore does not cover files on the volume.

### Verify a Neon backup / restore on a copy

1. In the Neon console, restore the production branch to a point in time (or
   create a branch from the backup/PITR timestamp). Neon restore does not
   overwrite the source branch; it produces a new branch with its own
   `DATABASE_URL`.
2. Copy `$BOOKIFY_STORAGE_DIR/uploads` from the volume or backup to a scratch
   path (keep it read-only; the check below does not modify it).
3. Run the read-only data-safety check against the restored branch and uploads
   copy:

```bash
cd apps/backend
.venv/bin/python scripts/data_safety_check.py \
  --database-url "postgresql://...neon.tech/neondb?sslmode=require" \
  --uploads-dir /tmp/bookify-uploads-copy
```

Exit `0` means the `vector` extension and tables exist, every ready document
has chunks and a matching upload file, and there are no orphaned chunks,
upload files, workspace rows, or messages. Exit `1` lists each problem;
`--json` prints the same report for automation. If the copy is backend-only
(frontend tables absent), the workspace/message checks are skipped with a
notice instead of failing.

### Re-index a restored copy

`scripts/reindex_documents.py` accepts `--database-url` and `--uploads-dir`, so
it can target a Neon branch or restored copy without editing `.env` or touching
production. The target host/database and uploads path are printed first
(credentials are never printed).

```bash
cd apps/backend
# Preview what the copy would re-embed (no API calls)
.venv/bin/python scripts/reindex_documents.py \
  --database-url "$NEON_BRANCH_URL" --uploads-dir /tmp/bookify-uploads-copy --dry-run

# Re-index the copy (MISTRAL_API_KEY must be set)
MISTRAL_API_KEY=... .venv/bin/python scripts/reindex_documents.py \
  --database-url "$NEON_BRANCH_URL" --uploads-dir /tmp/bookify-uploads-copy
```

Re-run `data_safety_check.py` against the copy afterwards; only switch
production to the restored branch once it reports zero errors.

### Confirm deletion

Deleting a document removes its upload file and legacy vector directory in the
backend, its `document_chunk` and `document_index` rows, and then — in one
frontend transaction — its `message` rows, `document` row, and any
`usage_subject.active_document_id` pointer. Confirm a deletion left nothing
behind:

```bash
cd apps/backend
.venv/bin/python scripts/data_safety_check.py --document-id <uuid>
```

That prints every surviving trace (upload file, index row, chunks, workspace
row, or messages) and exits `1` if any remain. A full run without
`--document-id` scans the whole database for orphaned files, chunks, and
messages.

### Rollback

1. **Frontend (Vercel):** promote the previous deployment (instant rollback).
   Drizzle migrations in this repo (`0000`–`0003`) are additive, so no DB
   down-migration is needed to run the previous build. If a future migration
   alters or drops existing columns/tables, roll back via a Neon branch restore
   (step 3) rather than ad-hoc down SQL.
2. **Backend (Railway):** redeploy the previous deployment. The `/data` volume
   (uploads) survives redeploys and is shared by both versions; keep a single
   replica as documented above.
3. **Database:** roll back code first; restore Neon data only if a bad change
   corrupted rows. Restore to a new Neon branch at the target timestamp, point
   `DATABASE_URL` at that branch in both Vercel and Railway, and restore the
   matching uploads-volume copy. If the index is stale or missing, run
   `reindex_documents.py` with `--database-url` / `--uploads-dir`, then
   `data_safety_check.py`, and only route traffic to the branch when it exits
   `0`.
4. **Secret mismatch:** rotate `BOOKIFY_API_SECRET` (Railway) and
   `BACKEND_API_SECRET` (Vercel) together in the same deploy so the pair stays
   aligned.

## Deploy checklist

1. Backend env set (including `DATABASE_URL`), volume mounted,
   `BOOKIFY_WARM_ON_STARTUP=false`.
2. Frontend env set, `BACKEND_API_SECRET` identical to the backend secret.
3. Migrations applied (frontend Drizzle; backend tables self-create).
4. `GET /health` returns 200 from the public backend URL.
5. Upload a document (`PDF`, `DOCX`, `TXT`, or `MD`) → status goes
   `queued → indexing → ready`.
6. Ask a question → tokens stream, citations resolve to pages (PDF) or chunks
   (text).
7. Import `https://example.com` from the sidebar → it becomes a text document;
   a private URL such as `http://127.0.0.1` is rejected.
8. `curl -H "X-Bookify-Secret: wrong" $BACKEND/documents/x` returns 401.
9. Redeploy the backend and confirm the document still opens (uploads volume +
   Neon index).
10. Run `scripts/reindex_documents.py` once for documents uploaded before 3.1.
11. Run `scripts/data_safety_check.py` and confirm it exits `0` (no orphaned
    files, chunks, or messages).
12. Confirm a deleted document leaves nothing behind with
    `scripts/data_safety_check.py --document-id <uuid>` (see Data safety).

## Observability & Alerting

### Request correlation (`X-Request-ID`)

Every Next.js API route wrapped with `withWorkspaceRoute` resolves an incoming
`X-Request-ID` header (bounded to `[A-Za-z0-9._:-]{1,128}`) or generates a
UUIDv4, stores it in `AsyncLocalStorage`, forwards it on every `backendClient`
request, and echoes it on the response. FastAPI middleware reads or generates
`X-Request-ID`, stores it in `contextvars`, attaches it to every log record and
Sentry scope, and echoes it on every response (including `ServiceError` and error
responses).

To trace a single user request across both services, search both Vercel and
Railway logs for the `X-Request-ID` response header (or the `request_id` Sentry
tag).

### Structured logs

Backend logs default to single-line JSON (`BOOKIFY_LOG_FORMAT=json`) with:

- `timestamp`, `level`, `logger`, `message`, `request_id`
- Optional fields: `event`, `document_id`, `status_code`, `duration_ms`,
  `method`, `path`, `attempt`, `max_attempts`, `source_kind`, `ocr_provider`,
  `chunks`

Key backend `event` values:

| Event | Level | Meaning |
|---|---|---|
| `http_request` | `INFO` / `WARNING` / `ERROR` (`DEBUG` for `/health`) | Completed HTTP request with `status_code` and `duration_ms` |
| `http_request_error` | `ERROR` | Unhandled exception during request handling |
| `document_queued` | `INFO` | Upload or URL import accepted for indexing |
| `document_ready` | `INFO` | Indexing finished and document is searchable |
| `document_failed` | `ERROR` | Indexing failed and document was marked `failed` |
| `document_stalled` | `INFO` | Watchdog detected a stalled document and auto-retried it |
| `document_max_attempts_exceeded` | `WARNING` (+ Sentry `error` event) | Stalled document hit `BOOKIFY_INDEX_MAX_ATTEMPTS` and was marked `failed` |
| `document_stalled_file_missing` | `WARNING` (+ Sentry `warning` event) | Stalled document could not be retried because its file is missing |
| `chat_retrieval` | `INFO` | Hybrid retrieval completed for a chat turn |

Frontend 5xx and unexpected route errors log structured JSON (`event: "api_error"`)
with `request_id`, `method`, `path`, `status_code`, `actor_type`, and `error`,
and report to Sentry tagged with `request_id`, `route`, `method`, and
`status_code`.

### Recommended alert rules

1. **Stalled document permanently failed (Sentry):**
   - Condition: `event:document_max_attempts_exceeded` count `>= 1` in 5 minutes.
   - Action: Notify immediately — indicates a crash loop, bad upload, or
     sustained indexing outage.
2. **Stalled document missing file (Sentry):**
   - Condition: `event:document_stalled_file_missing` count `>= 1` in 15 minutes.
   - Action: Check the Railway `/data` volume mount and replica count.
3. **Failed indexing rate (Railway logs / Sentry):**
   - Condition: `event="document_failed"` > 3 events in 15 minutes (or > 10% of
     `document_queued`).
   - Action: Inspect `ocr_provider`, `MISTRAL_API_KEY` quota (402/429 breadcrumbs),
     and Neon connectivity.
4. **5xx spike (Sentry / Vercel / Railway):**
   - Condition: `status_code >= 500` > 5 events in 5 minutes on either frontend
     (`event:api_error`) or backend (`event:http_request`).
   - Action: Pivot on `request_id` between Vercel, Railway, and Sentry to
     isolate whether the failure originated in Next.js, FastAPI, Neon, or
     Mistral.

## CI and evals

- `.github/workflows/ci.yml` runs on every push/PR: backend `ruff` + `pytest`,
  frontend `tsc` + `eslint` + `next build`. Everything is offline — no API keys
  needed.
- `.github/workflows/rag-eval.yml` is manual (`workflow_dispatch`) and needs a
  `MISTRAL_API_KEY` repository secret. See `apps/backend/RAG.md` for the golden
  set, thresholds, and the current known failure.

### Soak / load test

Run `apps/backend/scripts/soak_test.py` to exercise concurrent upload → index →
SSE `/chat/stream` → delete cycles and assert index queue completion, `/health/ready`
pool health, memory growth, and SSE latency:

```bash
cd apps/backend
# Offline smoke mode (in-process TestClient + MemoryStore + deterministic stubs)
.venv/bin/python scripts/soak_test.py --concurrency 4 --iterations 2

# Against a staging deployment
.venv/bin/python scripts/soak_test.py \
  --base-url https://bookify-staging.up.railway.app \
  --secret "$BOOKIFY_API_SECRET" \
  --concurrency 4 --iterations 2 --max-sse-p95-ms 15000
```

## Known deploy gaps (after Phase 3.7)

- Uploaded files still live on the volume; there is no object storage or
  signed-URL access. This is the remaining reason for a single replica.
- URL import fetches one page per request; there is no crawling, sitemap, or
  authenticated-page support.
- The embedding dimension is fixed at `RAG_EMBEDDING_DIM` (1024). Switching
  embedding models with a different size needs a schema change plus a reindex.
- Background indexing runs in-process; an automatic watchdog now sweeps stalled
  `queued`/`indexing` documents with advisory-locked single-worker execution
  and retries up to `BOOKIFY_INDEX_MAX_ATTEMPTS`.
