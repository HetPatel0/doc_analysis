# F07 — Whole-Document Map-Reduce Insights + Page Chips

| Field | Value |
|---|---|
| **Status** | `planned` |
| **Track** | RAG & AI Quality |
| **Wave** | Wave 1 (Core Moat) |
| **Effort** | M (1 week) |
| **Impact** | 5/5 |
| **Mistral-Only** | Yes (uses Mistral chat + optional Batch API) |
| **Prerequisites** | None (pairs well with `F01`/`F02` for clickable cited insights) |
| **Related Audit** | [Audit #2](../code-audit.md#2-insights-silently-ignore-everything-past-the-first-12000-characters-high) |

## Problem & Market Validation
Bookify's Insights tab currently truncates every document to its opening ~12,000 characters (`MAX_CHUNKS = 12`). On a 100-page textbook, technical spec, or contract, chapters 2–N disappear silently from the summary, key points, action items, and quiz. Readers lose trust the moment they notice the summary stops at the introduction. NotebookLM and Adobe Acrobat AI both synthesize across the *whole* document and anchor takeaways to clickable source citations.

## Current Codebase Reality
- `apps/backend/app/services/insights.py:17-18`: `MAX_SOURCE_CHARS = 12_000`, `MAX_CHUNKS = 12`.
- `apps/backend/app/services/insights.py:49-68`: `_excerpt()` reads only the opening 12 chunks in linear order.
- `apps/backend/app/schemas.py`: `key_points: list[str]`, `action_items: list[str]`, `quiz: list[QuizQuestion]` — none carry `page` / `chunk` citations.
- `apps/frontend/components/document-insights.tsx`: renders plain text bullets with no citation chips, no Regenerate button, and no Markdown copy button.

## Detailed Design

### Backend Changes
1. **Hierarchical Map-Reduce (`insights.py`)**
   - **Short docs (≤ 12k chars):** keep the fast single-call path.
   - **Medium/Long docs (> 12k chars):**
     - Group chunks into ordered windows of ~10,000 chars each (keeping `page_number` and `chunk_index` ranges attached), capped at e.g. 20 windows (even-strided coverage if a massive book exceeds 20 windows, always reporting `coverage_percent`).
     - **Map step:** in bounded parallel threads (`max_workers=4`, or Mistral Batch when async), extract compact 3–5 bullet section digests tagged with page numbers.
     - **Reduce step:** merge all section digests into the final structured JSON (`summary`, `key_points`, `action_items`, `quiz`, plus `suggested_questions` for `F08`).
2. **Cited Insight Schema (backwards-compatible)**
   - Add optional structured fields alongside or upgrading the arrays:
     - `key_points`: support `{ text, page, chunk }` (with frontend accepting plain `string` for legacy rows!).
     - `action_items`: support `{ text, page, chunk }`.
     - `quiz`: add `page: int | None` and `chunk: int | None` to `QuizQuestion`.
     - `insights_coverage: float` (e.g. `1.0` = 100% of chunks analyzed).
3. **Regenerate Endpoint**
   - `POST /documents/{document_id}/insights/regenerate` (frontend proxy `/api/documents/[documentId]/insights/regenerate`) so users whose insights failed during a Mistral 429 don't have to re-upload the entire file!

### Frontend Changes (`document-insights.tsx`)
1. Render clickable `[p. X]` chips (`CitationChip`) next to each key point, action item, and quiz answer — clicking jumps straight to the PDF/text viewer.
2. Add a small coverage indicator in the Insights header (`100% OF DOCUMENT` or `COVERED 82%`) in `IBM Plex Mono`.
3. Add **Copy Markdown** and **Regenerate** buttons in the header row.

## Edge Cases & Failure Modes
- **Mistral 429 mid-reduce:** Keep partial status clean (`insights_status="unavailable"`), never fail a `ready` document, and let the user retry via **Regenerate**.
- **Legacy DB rows with `string[]`:** Normalize both `string` and `{text, page, chunk}` in the frontend adapter so older documents never crash.
- **Very long indexing wait:** Remember Bookify already sets `status="ready"` *before* insights run (`documents.py`), so map-reduce stays completely off the chat/viewer critical path!

## Files to Touch
- `apps/backend/app/services/insights.py`
- `apps/backend/app/schemas.py`
- `apps/backend/app/services/store.py` (optional `insights_coverage` column)
- `apps/backend/app/routers/documents.py`
- `apps/frontend/app/api/documents/[documentId]/insights/regenerate/route.ts` (new)
- `apps/frontend/components/document-insights.tsx`
- `apps/frontend/lib/workspace-types.ts`

## Acceptance Criteria
- [ ] A 40+ page fixture tests facts from the beginning, middle, and final chapter — all three appear in `summary` / `key_points` / `quiz`.
- [ ] Clicking a citation chip inside Insights switches to the document tab and jumps to the referenced page/chunk.
- [ ] **Regenerate** retries insights without re-uploading or re-embedding chunks.
- [ ] Legacy plain-string insights still render cleanly.
- [ ] Backend unit tests verify windowing, reduce merging, and graceful failure fallback.

## Cost & Risk Notes
- Map-reduce runs ~4–12 extra short Mistral calls on large PDFs only (small PDFs stay at 1 call). Cap max windows to bound worst-case token spend.
