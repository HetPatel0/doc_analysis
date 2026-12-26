# Bookify Codebase Audit Findings

> Verified directly against repository files on 2026-12-19. Every item links to the feature spec that resolves it.

## Summary

| # | Severity | Area | File & Lines | Linked Feature |
|---|---|---|---|---|
| 1 | HIGH | PDF Viewer | `apps/frontend/components/pdf-viewer.tsx:254-255` | [F01](./features/F01-pdf-text-layer-search-highlight.md), [F03](./features/F03-select-to-ask-bar.md) |
| 2 | HIGH | Document Insights | `apps/backend/app/services/insights.py:17-18,49-68` | [F07](./features/F07-map-reduce-cited-insights.md) |
| 3 | HIGH | Hybrid Retrieval & HNSW | `apps/backend/app/services/retrieval.py` & `store.py:226,585` | [F05](./features/F05-global-hybrid-search-iterative-scan.md) |
| 4 | MEDIUM | OCR Detection & Caps | `apps/backend/app/services/ocr.py:49,112,127` | [F04](./features/F04-mistral-ocr-4-1-layout-latex.md) |
| 5 | MEDIUM | Semantic Chunk Offsets | `apps/backend/app/services/chunking.py:188` | [F06](./features/F06-contextual-retrieval-semantic-offsets.md) |
| 6 | MEDIUM | Message & Source Persistence | `apps/frontend/lib/db/schema/app.ts:49,73` & `hooks/use-chat.ts` | [F02](./features/F02-citation-hover-quote-cards.md), [F18](./features/F18-object-storage-worker-queue.md) |

---

## Detailed Findings

### 1. PDF text selection, search, links & highlights are disabled (HIGH)
- **Where:** `apps/frontend/components/pdf-viewer.tsx:254-255`
- **Finding:** `PdfViewer` explicitly sets `renderTextLayer={false}` and `renderAnnotationLayer={false}`, and renders only a single `<Page pageNumber={page} />` at a time.
- **Impact:** Users cannot select/copy text from PDFs, press `Ctrl+F` to search inside a PDF, click internal TOC/hyperlink annotations, select a passage to ask Bookify about it, or see visual passage highlighting when clicking a citation chip.
- **Fix:** Enable both layers + pdfjs styles, add in-PDF search & optional continuous scroll, and match clicked citation snippets in the text layer (`F01`, `F03`).

### 2. Insights silently ignore everything past the first 12,000 characters (HIGH) — resolved
- **Where:** `apps/backend/app/services/insights.py`
- **Status:** Fixed in `F07` (hierarchical map-reduce across the full document with strided window coverage, clickable `[p. X]` / `[chunk Y]` chips, Copy Markdown, and `POST /documents/{document_id}/insights/regenerate`).
- **Where:** `apps/backend/app/services/insights.py:17-18, 49-68`
- **Finding:** `MAX_CHUNKS = 12` and `MAX_SOURCE_CHARS = 12_000` truncate the document to roughly the opening 5–8 pages before generating `summary`, `key_points`, `action_items`, and `quiz`. No warning is shown to the user.
- **Impact:** On textbooks, theses, or long contracts, chapters 2–N disappear entirely from the Insights tab.
- **Fix:** Replace single-window truncation with hierarchical map-reduce over the full document and attach clickable page citations to every insight (`F07`).

### 3. BM25 is trapped inside top-32 dense candidates & HNSW lacks `iterative_scan` (HIGH)
- **Where:** `apps/backend/app/services/retrieval.py` and `apps/backend/app/services/store.py:226, 585`
- **Finding:**
  1. `PostgresStore.similarity_search()` fetches only dense vector candidates (`max(2 * 16, 20) = 32` rows). BM25 only reranks those 32 rows; it cannot discover chunks outside the dense top-32. Exact error codes, contract section numbers, acronyms, or rare proper nouns missed semantically are never recovered.
  2. `document_chunk_embedding_idx` is a global HNSW index queried with `WHERE document_id = %s ORDER BY embedding <=> %s LIMIT %s`. Without `pgvector 0.8`'s `hnsw.iterative_scan`, post-filtering drops rows aggressively once the table holds many documents, silently returning fewer than `k` chunks for smaller documents.
- **Fix:** Add a generated `tsvector` column + GIN index for true SQL hybrid fusion (RRF) and enable `SET LOCAL hnsw.iterative_scan = 'relaxed_order'` (`F05`).

### 4. OCR misses mixed PDFs and silently truncates past `OCR_MAX_PAGES=40` (MEDIUM)
- **Where:** `apps/backend/app/services/ocr.py:49, 112, 127`
- **Finding:**
  1. `needs_ocr()` checks the whole-document character average (`sum(chars) < ocr_min_chars_per_page * page_count`). A 20-page PDF with 15 dense text pages and 5 scanned chart/appendix pages will not trigger OCR for those 5 pages.
  2. `_mistral_pages` and `_tesseract_pages` silently slice/cap at `settings.ocr_max_pages` (default `40`) without surfacing a truncation flag in `DocumentStatusResponse`.
- **Fix:** Move OCR detection per-page, record `ocr_truncated` / `pages_ocr_skipped`, and add layout-aware `mistral-ocr-4-1` mode for complex tables and LaTeX equations (`F04`).

### 5. Semantic chunking drops `start_index` metadata (MEDIUM) — resolved
- **Where:** `apps/backend/app/services/chunking.py`
- **Status:** Fixed. Semantic chunks now record `start_index` offsets against the page/document text (including recursive hard-splits inside a semantic group), verified by `tests/test_chunking.py`.
- **Finding:** Recursive chunking passes `add_start_index=True`, which `TextViewer` relies on to split segments and scroll/highlight cited chunks. `_split_page_semantically()` returns `Document` objects without `start_index`.
- **Impact:** Enabling `RAG_CHUNK_STRATEGY=semantic` silently breaks jump-to-chunk highlighting for TXT, DOCX, MD, and URL documents.
- **Fix:** Compute exact character offset against the normalized page/document string when constructing semantic chunks (`Wave 0` / `F06`).

### 6. Reloaded messages lose structured citation & `source_kind` metadata (MEDIUM)
- **Where:** `apps/frontend/lib/db/schema/app.ts:49, 73`, `apps/frontend/hooks/use-chat.ts`
- **Finding:**
  1. The `message` table stores plain `content` text only — no structured `citations` JSONB column. On page refresh, `use-chat.ts` can only recover footer citations via regex (`splitSourceFooter`), losing chunk numbers/snippets.
  2. The frontend `document` table has no `source_kind` column, so workspace snapshots guess the kind from file extensions (`sourceKindFromFileName`).
- **Fix:** Add nullable `citations` JSONB on `message` (`F02`) and `source_kind` text column on `document` (`Wave 0` / `F18`).

---

## Additional Operational Notes

- **Legacy local artifacts:** `apps/backend/vectorstores/` still holds old local Chroma folders on disk (gitignored via `.gitignore`, so not tracked in git, though `PLAN.md` Phase 4.8 removed `chroma_db/`). Safe to delete locally once confirmed unneeded.
- **In-process rate limiter:** `apps/frontend/lib/server/rate-limit.ts` uses an in-memory `Map` per serverless instance. It protects individual Vercel instances from bursts, not the global fleet — revisit during `PLAN.md` Phase 4.9.
- **Local upload storage:** `apps/backend/app/services/documents.py:170, 206, 264` reads/writes raw files on Railway disk (`uploads_dir`), coupling backup/scaling to a single volume (`F18`).
- **Open `PLAN.md` items:** Phase `4.9` (security pass) and Phase `4.10` (live Neon + Mistral manual QA) remain incomplete before starting Phase 5 monetization.
