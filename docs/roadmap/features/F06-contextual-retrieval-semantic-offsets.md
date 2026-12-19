# F06 — Contextual Retrieval Prefixes + Semantic Offset Fix

| Field | Value |
|---|---|
| **Status** | `planned` |
| **Track** | RAG & AI Quality |
| **Wave** | Wave 2 (Core Moat) |
| **Effort** | M (1–2 weeks) |
| **Impact** | 4/5 |
| **Mistral-Only** | Yes (uses Mistral chat + prompt caching / batch) |
| **Prerequisites** | Wave 0 semantic `start_index` fix; best paired after [F05](./F05-global-hybrid-search-iterative-scan.md) |
| **Related Audit** | [Audit #5](../code-audit.md#5-semantic-chunking-drops-start_index-metadata-medium) |

## Problem & Market Validation
Standard chunking rips sentences out of context. A chunk reading *"Revenue increased 14% year-over-year, driven by enterprise renewals"* doesn't say **which company, product, or fiscal year** it describes — so both vector embeddings and keyword search struggle to match *"What was Acme's 2024 enterprise growth?"*. Anthropic's **Contextual Retrieval** benchmark showed prepending a concise 50–100 token situational header to every chunk before embedding and BM25 indexing cuts retrieval failure rates dramatically when paired with hybrid search.

Additionally, Bookify's existing semantic chunker (`chunking.py:188`) omits `start_index`, breaking jump-to-chunk highlighting in `TextViewer`.

## Current Codebase Reality
- `apps/backend/app/services/chunking.py:188` (`_split_page_semantically`) returns `Document` objects without `start_index` metadata, unlike `_split_recursive` which enables `add_start_index=True`.
- `apps/backend/app/services/loaders.py:212` (`_load_docx`) strips heading styles and dumps all tables at the very bottom separated from the paragraphs that introduced them!
- `apps/backend/app/services/documents.py:461` embeds raw `chunk.page_content` directly without document title or section context.

## Detailed Design

### Part 1 — Fix Immediate Code Bugs (Zero LLM Cost)
1. **Semantic chunk `start_index`:** Track cursor position within `doc.page_content` when grouping sentences in `_split_page_semantically()` and attach exact `start_index` integer metadata. Add a regression test in `tests/test_chunking.py`.
2. **DOCX & Markdown structural ordering (`loaders.py`):**
   - Walk DOCX XML body elements in true document order so tables stay interleaved right after the heading/paragraph that introduces them (not exiled to the bottom!).
   - Preserve `section_heading` metadata for Markdown (`#`, `##`, `###`), DOCX (`Heading 1–3`), and PDF bookmarks/outline (via `pypdf` outline when available).

### Part 2 — Opt-in Contextual Retrieval (`RAG_CONTEXTUAL_PREFIXES=true|false|heading_only`)
1. **`heading_only` mode (FREE, instant):** Prepend `[Document: <file_name> | Section: <heading> | p. <n>]` to the text used for embedding and `search_vector` (`embedding_text` column or prefixed input), while keeping clean `content` for display/citations!
2. **`llm` mode (Anthropic pattern, opt-in):**
   - Send document summary/window + batch of chunks to Mistral with a tight prompt asking for a 1–2 sentence situational prefix per chunk (*"This excerpt is from Section 3 (Pricing) of Acme Corp's Q4 2024 report..."*).
   - Leverage Mistral prompt caching / batch processing to keep indexing cheap and fast.
   - Store `context_prefix text` on `document_chunk` so citations/UI still quote clean original text while `embedding` and `search_vector` index `context_prefix || ' ' || content`!
3. Run `scripts/rag_eval.py` comparing `off` vs. `heading_only` vs. `llm` on a **harder multi-section real-world corpus** (since the synthetic `nimbus-notes.pdf` is already saturated at `1.000`).

## Edge Cases & Failure Modes
- **Indexing latency:** Never block `status = "ready"` longer than necessary — `heading_only` adds ~0ms; `llm` contextual prefixes should run concurrently in bounded batches or fail open to `heading_only` on timeout/429.
- **Reindex requirement:** Changing `RAG_CONTEXTUAL_PREFIXES` changes embeddings; record `index_config_version` on `document_index` so `scripts/reindex_documents.py` knows which rows are stale.
- **Displayed quotes polluted with synthetic headers:** Keep `context_prefix` separate from `content` so `F01`/`F02` quote matching always hits verbatim document text!

## Files to Touch
- `apps/backend/app/config.py`
- `apps/backend/app/services/chunking.py`
- `apps/backend/app/services/loaders.py`
- `apps/backend/app/services/documents.py`
- `apps/backend/app/services/store.py` (`context_prefix` column, updated `search_vector` expression)
- `apps/backend/scripts/reindex_documents.py`
- `apps/backend/tests/test_chunking.py`, `tests/test_loaders.py`

## Acceptance Criteria
- [ ] `RAG_CHUNK_STRATEGY=semantic` emits accurate `start_index` offsets; `TextViewer` highlights the exact cited block.
- [ ] DOCX loader preserves paragraph-table reading order and captures section headings.
- [ ] `heading_only` mode prefixes embeddings and `search_vector` without polluting user-visible snippets.
- [ ] `llm` mode is configurable, fails open gracefully, and records eval lift in `apps/backend/RAG.md` against a harder multi-section fixture.

## Cost & Risk Notes
- `heading_only` mode: **$0 extra cost**, zero latency hit — great default!
- `llm` mode: small one-time indexing cost per upload; use `heading_only` for free/guest tiers and evaluate `llm` on Pro / long dense PDFs.
