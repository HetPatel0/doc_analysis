# F09 — Notebooks / Folders & Cross-Document Chat

| Field | Value |
|---|---|
| **Status** | `planned` |
| **Track** | Multi-Doc Workspace |
| **Wave** | Wave 2 (Big Differentiator) |
| **Effort** | L (2–4 weeks) |
| **Impact** | 5/5 |
| **Mistral-Only** | Yes |
| **Prerequisites** | [F02](./F02-citation-hover-quote-cards.md), [F05](./F05-global-hybrid-search-iterative-scan.md) (`iterative_scan` keeps multi-doc filtering accurate) |
| **Related Audit** | None (major product expansion) |

## Problem & Market Validation
Real-world research and coursework rarely fit inside one PDF. Reddit and HN threads repeatedly cite **single-document ceilings** as the main reason users abandon ChatPDF clones for NotebookLM, Anara, or Humata. Users want to drop 5 papers, 2 contract versions, or a full semester's slides into a **Notebook** and ask: *"Compare the methodologies across these 3 papers"*, *"What changed between v1 and v2?"*, or *"Find every mention of GDPR across all vendor agreements."*

## Current Codebase Reality
- `apps/backend/app/schemas.py`: `ChatRequest.document_id` is a single `str`.
- `apps/backend/app/services/store.py`: `similarity_search(document_id, ...)` filters strictly on one `document_id`.
- `apps/frontend/lib/db/schema/app.ts`: `documents` and `messages` are flat tables with no `notebook` / `folder` entity.
- `apps/frontend/components/doc-sidebar.tsx`: lists all user documents in a single flat list.

## Detailed Design

### Database Schema (Drizzle + Neon)
1. `notebook` table: `id (uuid)`, `owner_type`, `owner_id`, `title`, `description`, `created_at`, `updated_at`.
2. `notebook_document` join table: `(notebook_id, document_id)` unique pair, so one document can belong to multiple notebooks without re-uploading/re-embedding!
3. Add nullable `notebook_id` to `messages` (or thread table from `F11`) so notebook chats persist independently from single-document chats.

### Backend Retrieval & Prompt Changes
1. Extend `ChatRequest`:
   ```python
   document_id: str | None = None
   document_ids: list[str] = Field(default_factory=list)  # cross-doc mode
   ```
   Validate that at least one ready document is supplied (enforce ownership check on **every** ID in Next.js server route before proxying!).
2. **Balanced Multi-Doc Retrieval (`store.py` + `retrieval.py`):**
   - Naive global `WHERE document_id = ANY(%s) LIMIT top_k` lets one huge 300-page PDF crowd out a 4-page addendum!
   - Strategy: fetch top `per_doc_k = max(3, ceil(fetch_k / len(doc_ids)))` per document (or SQL window `ROW_NUMBER() OVER (PARTITION BY document_id ORDER BY score DESC)`), then run global RRF + rerank across the combined pool up to `top_k = min(8, max(5, len(doc_ids) * 2))`.
   - Format context labels with short filename disambiguation: `[Contract_v2.pdf, p. 4, chunk 2]`.
   - Return `source_document_id` and `file_name` inside every `Citation` object (`F02` already reserved `source_document_id`!).
3. **Comparison Mode Hint:** When user selects 2+ docs and asks a diff/comparison question, ensure at least 1–2 top chunks per selected doc enter the prompt context.

### Frontend UX
1. Add collapsible **Notebooks** section above Library in `doc-sidebar.tsx` (create, rename, delete, assign docs via checkbox menu).
2. Clicking a Notebook opens **Notebook Chat** where the header shows active source badges (`3 sources active`) with checkboxes to temporarily include/exclude specific files from the current question!
3. Clicking a citation chip like `[paper-a.pdf, p. 7]` automatically switches the right-hand `DocumentPanel` to `paper-a.pdf` on page 7 and highlights the snippet (`F01`/`F02`).

## Edge Cases & Failure Modes
- **Security / Ownership:** Never trust client-supplied `document_ids` blindly; verify EVERY ID belongs to `actor` via a single SQL query (`WHERE document_id IN (...) AND owner_type = ... AND owner_id = ...`).
- **One doc still indexing or failed:** Exclude non-ready docs from retrieval and show a small badge (`2/3 ready — indexing...`) instead of failing the whole notebook chat.
- **Guest limits:** Guests remain capped at 1 upload / 3 chats (making notebooks a compelling signed-in feature!).
- **Too many docs (> 15 selected):** Enforce balanced per-doc retrieval cap and warn cleanly if prompt context budget is tight.

## Files to Touch
- `apps/backend/app/schemas.py`
- `apps/backend/app/services/store.py`
- `apps/backend/app/services/retrieval.py`
- `apps/backend/app/services/formatting.py`
- `apps/backend/app/services/chat.py`
- `apps/frontend/lib/db/schema/app.ts` + Drizzle migration
- `apps/frontend/app/api/notebooks/**` (new routes)
- `apps/frontend/lib/server/workspace.ts`
- `apps/frontend/components/doc-sidebar.tsx`
- `apps/frontend/components/chat-panel.tsx`, `chat-message.tsx`, `pdf-chat-shell.tsx`

## Acceptance Criteria
- [ ] Users can create a Notebook, add/remove existing documents without re-uploading, and chat across them.
- [ ] Backend rejects unauthorized `document_ids` with 404/403 (unit + API tests).
- [ ] A comparison question across 2 differently sized PDFs retrieves evidence from BOTH documents.
- [ ] Clicking `[doc-b.pdf, p. 5]` loads `doc-b.pdf` in the right viewer and jumps straight to page 5.
- [ ] Deleting a document removes its `notebook_document` join rows cleanly.

## Cost & Risk Notes
- Higher prompt tokens per turn (up to ~8 chunks instead of 5), still small on `open-mistral-nemo`.
- Largest schema/UX change on the roadmap — ship Wave 1 + `F11` first so the workspace state stays clean.
