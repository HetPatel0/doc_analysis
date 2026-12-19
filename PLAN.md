# Bookify — Upgrade & Feature Plan

> Ordered by impact / risk. Do Phase 0-1 first, Phase 2-3 next, Phase 4 later.
> Stack: `apps/frontend` (Next.js 16 + Better-Auth + Drizzle + Neon) + `apps/backend` (FastAPI + LangChain + pgvector + Mistral).
>
> Status: Phases 0, 1, 2, 2.5, and 3 are **done** (Phase 3.7 merged 2026-11-21).
> The feature build is complete; the next focus is **stability** (Phase 4),
> not monetization. Paid plans / growth work is deferred to Phase 5 and should
> not start until Phase 4's exit criteria are met.
> A latency pass (2026-11-08) made `ready` available before insights, opened
> PDF previews during indexing, forwarded byte ranges, and pooled backend DB
> connections. A reliability pass added stalled-index detection + auto-recovery
> watchdog, delete-during-index protection, latest-message pagination, per-owner
> rate limits, and a readiness probe.

## Current pain points (why stability comes next)

1. No end-to-end or load testing — every feature is covered by unit tests, but
   nobody has proven the real upload → index → chat → delete flow under load.
2. Deployment is documented and CI-tested, but no staging environment has been
   smoke-tested from the repo; failure recovery (restart mid-index, Neon blip,
   Mistral 429) is only unit-tested.
3. `pdf-chat-shell.tsx` is ~470 lines (down from ~915 after extracting `document-panel`, `chat-panel`, and `chat-composer`).
4. Legacy artifacts (`chroma_db/`, `.venv.broken-*`) and stale docs make the
   repo harder to reason about after the pgvector migration.
5. No request tracing across frontend → backend, and no alerting on stalled or
   failed documents.

---

## Phase 0 — Prod hardening (DO FIRST, ~2-3 days)

Highest risk if skipped. No user-visible features, unblocks everything else.

| # | Task | Why first | Touches |
|---|------|-----------|---------|
| 0.1 | Replace `@app.on_event("startup")` with `lifespan` in `apps/backend/main.py:273` | Deprecated, will break on FastAPI upgrade | `main.py` |
| 0.2 | FE→BE auth: `BOOKIFY_API_SECRET` header checked on `/upload`, `/chat`, `/documents/*` | Anyone can call Railway URL directly today | `main.py`, `lib/server/workspace.ts`, Railway+Vercel env |
| 0.3 | Upload guards: 20MB max, `content-type` + magic-byte check, filename sanitize | OOM / disk-fill vector | `main.py:355` |
| 0.4 | `DELETE /documents/{id}` + delete Chroma dir + upload file + DB row | Storage grows forever on volume | `main.py`, `app/api/documents/[documentId]/route.ts`, `lib/server/workspace.ts` |
| 0.5 | Pin `requirements.txt`, remove unused `pandas/streamlit/openai/langchain-openai`, add `ruff` + `pytest` | Non-reproducible deploys | `requirements.txt` |
| 0.6 | Split `pdf-chat-shell.tsx`: `hooks/useWorkspace.ts`, `hooks/useChat.ts`, `components/auth-form.tsx` | Every later feature touches this file | `components/` |

Exit criteria: secret-protected BE, size-limited uploads, deletable docs, reproducible builds.

## Phase 1 — Core chat UX (DO SECOND, ~1 week)

Biggest perceived quality jump for least effort.

| # | Task | Why | Touches |
|---|------|-----|---------|
| 1.1 | Streaming chat: BE `StreamingResponse` (SSE) + FE reader | Blocking chat feels slow; streaming = 3x perceived speed | `main.py:/chat`, `app/api/documents/chat/route.ts`, `pdf-chat-shell` |
| 1.2 | Markdown answers: `react-markdown` + code blocks + copy button + retry/stop | Answers are plain text today | `components/chat-message.tsx` (new) |
| 1.3 | Persist messages: new `message` table (`document_id, role, content, created_at`), load on refresh | Refresh wipes conversation today | `lib/db/schema/app.ts`, `drizzle/`, `lib/server/workspace.ts` |
| 1.4 | Upload UX: drag-drop, progress bar, client-side PDF + size check | Poll loop (1s x 120) with no feedback | `components/pdf-dropzone.tsx` |
| 1.5 | Error states + Sentry (FE + BE) | `backend unreachable` gives no retry path | `sentry.*`, routes |

Exit criteria: token streaming, refresh-safe history, markdown with citations.

## Phase 2 — Multi-doc workspace (THIRD, ~1-2 weeks) — done

Removes the "one PDF at a time" ceiling.

| # | Task | Why later | Touches |
|---|------|-----------|---------|
| 2.1 | Document library sidebar: list all docs per owner, switch active, delete | Schema already has `documents` table; only `findLatestDocument` blocks this | `lib/server/workspace.ts:98`, `app/api/workspace/route.ts`, new `components/doc-sidebar.tsx` |
| 2.2 | Per-document chat history + `chatsUsed` already exists | Depends on 1.3 | `message` table |
| 2.3 | Side-by-side PDF viewer (`react-pdf`) + click citation → jump to page | Citations are `p. X` strings today, not actionable | `components/pdf-viewer.tsx`, `format_context` in `main.py:198` |
| 2.4 | Auto-summary / action-items / quiz on upload complete | High demo value, cheap (one extra LLM call) | `main.py`, chat route |

## Phase 2.5 — Measurable + deployable (done)

Inserted before Phase 3: without a harness and a working start command, every
retrieval change is a guess.

| # | Task | Status |
|---|------|--------|
| 2.5.1 | Offline pytest suite for retrieval, uploads, auth, indexing, OCR, chat streaming (56 tests) | ✅ |
| 2.5.2 | Golden-set RAG eval (`scripts/rag_eval.py`) with hit-rate/keyword/refusal scoring | ✅ |
| 2.5.3 | CI: backend `ruff` + `pytest`, frontend `tsc` + `eslint` + `build`; manual eval workflow | ✅ |
| 2.5.4 | Deploy audit + fix: broken `start_prod.sh`, env matrix, volume/state requirements, OCR packages | ✅ |

Baseline recorded in `apps/backend/RAG.md`: hit rate 1.0, answer recall 0.875,
one real paraphrase refusal (model limitation, fixed in 3.3).

## Phase 3 — RAG quality + scale (FOURTH, ~2 weeks)

Do after UX, because better retrieval is invisible if chat UX is poor.
Order changed after the eval baseline: measure, fix hard failures (OCR), then
retrieval tuning, then storage scale.

| # | Task | Why later | Touches |
|---|------|-----------|---------|
| 3.1 | Migrate Chroma FS → `pgvector` on Neon | Railway volume + per-doc Chroma dirs won't scale; you already pay for Neon | ✅ `app/services/store.py`, `documents.py`, `chat.py` |
| 3.2 | OCR fallback: scanned PDF → Mistral OCR, then tesseract | `PyPDFLoader` returns nothing on scans → `failed` before | ✅ `app/services/ocr.py` |
| 3.3 | Hybrid retrieval: BM25 + vector + rerank, query-rewrite with history | Naive term-count rerank; eval baseline fails a paraphrase question | ✅ `app/services/retrieval.py`, `query_rewrite.py`, `chat.py` |
| 3.4 | Chunking experiments: semantic splitter option | Env knobs exist (`RAG_CHUNK_*`); no semantic splitter yet | ✅ `app/services/chunking.py`, `documents.py` |
| 3.5 | Evals: golden PDF + Q/A set, `pytest` RAG regression | Prevents silent quality drops | ✅ `tests/`, `scripts/rag_eval.py` |
| 3.6 | Support DOCX/TXT/MD + URL import | PDF-only limits adoption | ✅ `app/services/loaders.py`, `url_import.py`, `documents.py` |
| 3.7 | Real-world eval corpus + self-healing indexing watchdog | Stalls on deploy/restart; real uploads have tables/scans/DOCX | ✅ `scripts/rag_eval.py`, `app/services/documents.py`, `store.py`, `main.py` |

## Phase 4 — Stability & hardening (NEXT, ~1-2 weeks)

Goal: make the current feature set boringly reliable before adding anything new.
No new user-facing features in this phase.

| # | Task | Why now | Touches |
|---|------|---------|---------|
| 4.1 | Finish the frontend split: `pdf-chat-shell.tsx` → container + `document-panel` / `chat-panel` / `chat-composer` | ✅ Extracted `document-panel.tsx`, `chat-panel.tsx`, `chat-composer.tsx` | `components/pdf-chat-shell.tsx`, `components/` |
| 4.2 | End-to-end tests (Playwright): signup → upload PDF/DOCX/TXT/URL → index → stream chat → citations → delete → refresh history | ✅ Added `apps/frontend/e2e/workspace.spec.ts` + CI job (`bun run test:e2e`) | `apps/frontend/e2e/`, CI |
| 4.3 | Soak/load test: N concurrent uploads + chats, watch memory, DB connections, index queue, SSE latency | ✅ Added `apps/backend/scripts/soak_test.py` (offline smoke + staging target) + `tests/test_soak.py` | `scripts/soak_test.py`, `tests/test_soak.py`, `DEPLOY.md` |
| 4.4 | Failure drills: restart backend mid-index, kill DB connection, simulate Mistral 429/timeout, full disk, watchdog auto-retry; assert no orphaned/duplicate chunks | ✅ Added `tests/test_failure_drills.py` + upload cleanup on ENOSPC/DB error | `app/services/documents.py`, `tests/test_failure_drills.py` |
| 4.5 | Data safety: verify Neon backup/restore, reindex script on a copy, deletion removes files + chunks + messages; document rollback | ✅ Added `scripts/data_safety_check.py`, copy overrides on `scripts/reindex_documents.py`, deletion/idempotent-delete handling, `tests/test_data_safety.py`, and backup/restore/rollback runbook in `DEPLOY.md` | `scripts/reindex_documents.py`, `scripts/data_safety_check.py`, `DEPLOY.md` |
| 4.6 | Observability: request ID from frontend → backend, structured logs, Sentry breadcrumbs, alert on stalled/failed documents and 5xx rate | ✅ End-to-end `X-Request-ID`, JSON structured logs, Sentry breadcrumbs & tags, watchdog alerts, `DEPLOY.md` alert rules | `app/observability.py`, `main.py`, `lib/server/request-context.ts`, `lib/server/route.ts`, `lib/server/backend-client.ts`, `DEPLOY.md` |
| 4.7 | Staging deployment: deploy a staging FE+BE, run the 4.2 smoke suite against it, confirm the full env matrix and secret rotation | "Deployable" is documented, not proven | `DEPLOY.md`, Vercel + Railway |
| 4.8 | Repo hygiene: delete `chroma_db/` + `.venv.broken-*`, update pinned deps, run migrations on a DB copy, document rollback | ✅ Deleted `chroma_db/` + `.venv.broken-*` + stale `chromadb` venv packages; updated safe patch/minor pins in `requirements.txt` (`pytest` 220 passed); verified Drizzle `0000`–`0002` + snapshots + schema alignment offline and `data_safety_check.py` (0 errors); updated migration/rollback notes in `DEPLOY.md` (live scratch-DB replay deferred — no local Postgres/Docker running) | repo root, `requirements.txt`, `drizzle/`, `DEPLOY.md` |
| 4.9 | Security pass: secret rotation path, CORS review, burst-test rate limits, upload fuzzing, URL-import SSRF review | Cheap now, expensive after a real incident | `app/security.py`, `url_import.py`, `rate-limit.ts` |
| 4.10 | Full manual QA pass: test the whole app end-to-end against live Neon + Mistral (signup/login, guest→user claim, upload/URL import, preview, streaming chat, citations, delete) and fix real-env issues | Unit/E2E mocks miss real driver/network issues (e.g. `neon-http` lacking `db.transaction`) | `apps/frontend/`, `apps/backend/` |

Exit criteria: e2e suite green in CI, a staging deploy that survives the failure
drills, no unexplained failed/stalled documents after a 24h soak, and rollback
documented. Only then start Phase 5.

## Phase 5 — Growth / monetization (LATER)

Do not start until Phase 4 exit criteria are met.

| # | Task | Depends on |
|---|------|------------|
| 5.1 | Stripe: Pro tier (unlimited docs/chats), usage gating via existing `usage_subject` table | Phase 4 |
| 5.2 | Shareable public chat links + export to MD/PDF | 1.3, 2.2 |
| 5.3 | Team workspaces, API keys | 2.1, 0.2 |
| 5.4 | Analytics (PostHog), guest→user conversion funnel, PWA/mobile polish | 1.x |

---

## Recommended build order (TL;DR)

```
Done:    0.x → 1.x → 2.x → 2.5 → 3.1 → 3.2 → 3.5 → 3.3 → 3.1 → 3.4 → 3.6 → 3.7 → 4.1 → 4.2 → 4.6 → 4.4 → 4.3 → 4.5 → 4.8
Now:     4.9 → 4.10 (4.7 staging deploy deferred)
Later:   5.1 → 5.2 → 5.3 → 5.4
```

## What NOT to do yet

* Don't add billing, share links, teams, or analytics until Phase 4 is green —
  stability work is cheaper before there are paying users to break.
* Don't add more LLM providers — Mistral-only keeps evals simple.
* Don't add i18n / theming system — single theme toggle is enough until retention.
* Don't self-host embeddings — Mistral embeddings + pgvector is enough scale for now.
