# F10 — Structured Comparison Matrix (Folder-to-Table Extraction)

| Field | Value |
|---|---|
| **Status** | `planned` |
| **Track** | Multi-Doc Workspace |
| **Wave** | Wave 3 (Big Differentiator) |
| **Effort** | M (1–2 weeks) |
| **Impact** | 5/5 |
| **Mistral-Only** | Yes (uses Mistral Structured Outputs / JSON Schema) |
| **Prerequisites** | [F09](./F09-notebooks-cross-doc-chat.md) (Notebooks) & [F02](./F02-citation-hover-quote-cards.md) (citation snippets) |
| **Related Audit** | None (flagship differentiation feature) |

## Problem & Market Validation
This is **Anara's** and **Elicit's** standout feature — and one of the few AI document capabilities users happily pay subscriptions for. When reviewing 8 research papers, 5 vendor proposals, or 12 resumes, nobody wants to read 8 separate chat logs. They want a **spreadsheet matrix**: rows = documents, columns = structured fields (*Method, Dataset, Sample Size, Key Result, Limitation* or *Termination Notice, Liability Cap, Renewal Term*), with **every single cell clickable back to the exact PDF page and quote**.

## Current Codebase Reality
- No structured extraction service or matrix UI exists today.
- `apps/backend/app/services/insights.py` already shows a lightweight JSON-parsing pattern — upgrade to Mistral's strict JSON schema outputs for reliable cell extraction.

## Detailed Design

### Database Schema
- `extraction_matrix` (`id`, `notebook_id`, `owner_id`, `title`, `columns jsonb`, `created_at`).
- `extraction_cell` (`id`, `matrix_id`, `document_id`, `column_key`, `value text`, `status` [`pending|done|not_found|error`], `citation jsonb`, `updated_at`).

### Backend (`apps/backend/app/services/extraction.py` — new)
1. **Preset Templates:**
   - *Literature Review:* Research Question, Methodology, Dataset/Sample, Key Finding, Limitations.
   - *Contract Audit:* Effective Date, Term/Renewal, Termination Clause, Liability Cap, Governing Law.
   - *Resume Screening:* Years Exp, Core Stack, Notable Metric/Impact, Education, Notice/Location.
   - *Custom Columns:* user supplies `{ name, instruction, type: "text|number|boolean|list" }`.
2. **Per-Cell Grounded Extraction:**
   - For each `(document, column)`, run hybrid retrieval using `column.name + " " + column.instruction` against that specific document (top 3–4 chunks).
   - Call Mistral with strict JSON schema: `{ value: string | null, quote: string | null, page: int | null, chunk: int | null, found: boolean }`.
   - Batch/parallelize safely with bounded concurrency (`asyncio.Semaphore(4)`), returning progress over SSE or polling so cells fill in live like a spreadsheet!
   - If `found === false`, render `"Not stated"` honestly — never guess.

### Frontend (`apps/frontend/components/matrix-view.tsx` — new)
- Flat hairline Drafting-Vellum spreadsheet (`0px` cells, horizontal scroll container, sticky first column with doc name).
- Clicking any filled cell opens the side quote popover or jumps the `DocumentPanel` directly to `(documentId, page)` with `quote` highlighted (`F01`).
- **Add Column** button to append a new column dynamically without recomputing existing columns.
- **Export CSV** and **Export Markdown Table** buttons (with optional inline page references).

## Edge Cases & Failure Modes
- **Mistral 429 rate limits on large grids (e.g., 10 docs × 6 cols = 60 cells):** Group columns per document into *one* structured JSON call per document (reduces 60 calls → 10 calls!) whenever top-k retrieved chunks cover them, falling back to per-column retrieval for sparse fields.
- **Cell truncation / overly wordy LLM output:** Constrain prompt to concise scannable values (≤ 180 chars) with full detail inside the hover quote.
- **Document deleted:** Cascade-delete its `extraction_cell` rows cleanly.

## Files to Touch
- `apps/backend/app/services/extraction.py` (new)
- `apps/backend/app/routers/notebooks.py` (new, shared with `F09`)
- `apps/frontend/lib/db/schema/app.ts` + Drizzle migration
- `apps/frontend/app/api/notebooks/[notebookId]/matrix/**` (new)
- `apps/frontend/components/matrix-view.tsx` (new)
- `apps/frontend/components/pdf-chat-shell.tsx`

## Acceptance Criteria
- [ ] User can create a Matrix from a Notebook using a preset or custom columns.
- [ ] Cells populate reliably with `"Not stated"` when absent (zero fabricated values).
- [ ] Clicking any cell jumps straight to the source document, page, and highlighted quote.
- [ ] Export produces valid CSV (proper escaping) and readable GFM Markdown.
- [ ] Adding a new column computes only the new column cells.

## Cost & Risk Notes
- Grouping extractions per document keeps a 10-doc × 5-col table to ~10 cheap Mistral calls.
- Ideal candidate for Pro tier gating in `PLAN.md` Phase 5.1!
