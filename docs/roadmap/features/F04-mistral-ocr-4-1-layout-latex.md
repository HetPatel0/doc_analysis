# F04 — Mistral OCR 4.1 Per-Page + Tables, LaTeX & Bounding Boxes

| Field | Value |
|---|---|
| **Status** | `planned` |
| **Track** | Trust & Citations |
| **Wave** | Wave 2 (Core Moat) |
| **Effort** | M (1–2 weeks) |
| **Impact** | 5/5 |
| **Mistral-Only** | Yes (`mistral-ocr-4-1` / `mistral-ocr-latest`) |
| **Prerequisites** | `MISTRAL_API_KEY` (already configured); pairs with `F01` for bbox highlights |
| **Related Audit** | [Audit #4](../code-audit.md#4-ocr-misses-mixed-pdfs-and-silently-truncates-past-ocr_max_pages40-medium) |

## Problem & Market Validation
"PDFs are printer instructions, not semantic layouts." Broken multi-column academic papers, flattened financial tables, unreadable LaTeX equations, and missed scanned appendix pages are the #1 technical complaint across Reddit's r/LLMDevs and r/RAG. Mistral's **OCR 4.1** (`mistral-ocr-4-1`, alias `mistral-ocr-latest`) natively outputs structured Markdown tables, LaTeX math, typed layout blocks (titles, tables, equations, signatures), confidence scores, 170 languages, and **paragraph-level bounding boxes** — at roughly **$4/1k pages** ($2/1k batch) or **$5/1k annotated** ($2.50/1k batch).

## Current Codebase Reality
- `apps/backend/app/services/ocr.py:49` (`needs_ocr`) compares *whole-document* total characters against `ocr_min_chars_per_page * page_count`. Mixed PDFs (15 digital text pages + 5 scanned chart/table pages) completely skip OCR on the 5 scanned pages.
- `apps/backend/app/services/ocr.py:112, 127` silently drops pages beyond `OCR_MAX_PAGES=40` with zero user-facing warning in `DocumentStatusResponse`.
- `apps/backend/app/services/loaders.py:193` uses `PyPDFLoader` for all digital PDFs, which flattens multi-column papers and tables into scrambled reading order.
- `apps/frontend/components/chat-message.tsx` renders Markdown/GFM tables via `remark-gfm`, but has no LaTeX math rendering (`remark-math` + `rehype-katex`).

## Detailed Design

### Backend Changes
1. **Per-page OCR detection (`ocr.py`)**
   - Identify pages individually: `scanned_pages = [p for p in pages if len(p.page_content.strip()) < settings.ocr_min_chars_per_page]`.
   - When `scanned_pages` is non-empty, OCR only those page indices (faster & cheaper than OCRing the whole PDF!) and splice them back in order, preserving `page` / `page_number`.
2. **Surface truncation clearly (`schemas.py`, `documents.py`)**
   - Add `ocr_pages_processed: int = 0`, `ocr_pages_skipped: int = 0`, and `ocr_truncated: bool = False` to `DocumentStatusResponse` and `document_index`.
   - Display a subtle non-blocking banner in `DocumentPanel` / `ChatPanel` when `ocr_truncated === true` (e.g., *"Pages 41–112 were scanned and skipped due to the 40-page OCR cap"*).
3. **Opt-in / Auto layout-aware OCR mode (`OCR_LAYOUT_MODE`)**
   - Add config knob `OCR_LAYOUT_MODE=scanned_only | auto | always` (default `scanned_only` to protect cost until tested).
   - In `auto` mode, detect complex layouts (many lines with large column gaps, dense math glyph frequency, or table heuristics) and pass the PDF through `mistral-ocr-4-1` so tables render as clean Markdown tables and equations as LaTeX (`$...$`, `$$...$$`).
   - Optionally persist block/paragraph bounding boxes in a nullable `bbox jsonb` column on `document_chunk` (normalized `[x0, y0, x1, y1]` per page) so `F01` can draw exact rectangle highlights even on scans!
4. **Chunking safety for tables**
   - Avoid splitting Markdown tables mid-row in `chunking.py` (prefer splitting before/after blank lines around pipe tables).

### Frontend Changes
1. Install `remark-math`, `rehype-katex`, and `katex` CSS in `apps/frontend` so LaTeX equations in assistant responses render crisply instead of raw `\\frac{a}{b}`.
2. Show `OCR · MISTRAL` or `OCR TRUNCATED` metadata badge in `DocumentPanel` header / `Insights` pane so users know how the file was parsed.
3. Optional bbox overlay layer in `PdfViewer` consuming `bbox` metadata when text-layer matching fails.

## Edge Cases & Failure Modes
- **Mistral OCR 402/429 quota error:** Reuse `_translate_upstream_error()` messaging and fall back gracefully to local `tesseract` (when `OCR_PROVIDER=auto` and binaries exist) or extracted text-layer pages.
- **Huge PDFs (> 20MB base64 payload):** Guard payload size before base64 encoding; split into page-range PDF chunks if needed (using `pypdf` writer) and respect `OCR_MAX_PAGES`.
- **LaTeX delimiters colliding with currency (`$5` and `$10`):** Configure `remark-math` with `singleDollarTextMath: false` or safe escaping so `"$5 to $10"` never renders as italic math.

## Files to Touch
- `apps/backend/app/config.py`
- `apps/backend/app/schemas.py`
- `apps/backend/app/services/ocr.py`
- `apps/backend/app/services/documents.py`
- `apps/backend/app/services/store.py` (optional `bbox jsonb` + truncation columns)
- `apps/backend/app/services/chunking.py`
- `apps/frontend/components/chat-message.tsx`
- `apps/frontend/components/document-panel.tsx`
- `apps/frontend/components/pdf-viewer.tsx`
- `apps/frontend/lib/workspace-types.ts`

## Acceptance Criteria
- [ ] A mixed PDF (text pages + 2 scanned image pages) triggers OCR specifically for the 2 scanned pages while preserving native text on the rest.
- [ ] A scanned PDF exceeding `OCR_MAX_PAGES` surfaces `ocr_truncated: true` and displays a clear warning banner in the UI.
- [ ] Table-heavy test fixture preserves column/row alignment in retrieved Markdown context and chat answers.
- [ ] Inline/block LaTeX equations render cleanly in `ChatMessage` while `"$5 and $10"` renders as normal currency text.
- [ ] Add mixed-PDF + table regression fixture to `apps/backend/tests/test_ocr.py` and `rag_eval.py`.

## Cost & Risk Notes
- Standard OCR 4.1: **~$0.10 for a 25-page paper** ($0.05 via Batch API). Annotated/bbox pass: ~$0.125/25 pages.
- Keep `scanned_only` as default so free/guest traffic stays predictable; allow Pro users (`Phase 5`) or per-upload toggle to enable `layout-aware OCR`.
