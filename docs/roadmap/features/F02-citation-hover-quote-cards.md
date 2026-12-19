# F02 — Citation Hover Quote Cards + Persistent Metadata

| Field | Value |
|---|---|
| **Status** | `planned` |
| **Track** | Trust & Citations |
| **Wave** | Wave 1 (Quick Win) |
| **Effort** | S (1–3 days) |
| **Impact** | 5/5 |
| **Mistral-Only** | Yes |
| **Prerequisites** | None (Wave 0 schema migration recommended for `message.citations` JSONB) |
| **Related Audit** | [Audit #6](../code-audit.md#6-reloaded-messages-lose-structured-citation--source_kind-metadata-medium) |

## Problem & Market Validation
Today, clicking `[p. 4]` jumps the viewer, and refreshing the page loses structured citation metadata because `message` only stores plain text. Readers verifying dense papers or contracts want instant proof *in place*: hover (or keyboard-focus) a citation chip and immediately read the exact source sentence before deciding whether to inspect the full page. This is one of the highest-praised UX details in Anara, NotebookLM, and Perplexity.

## Current Codebase Reality
- `apps/backend/app/services/formatting.py:44` (`build_citations`) returns `{label, page, chunk}` without any text excerpt/snippet.
- `apps/backend/app/schemas.py:14` (`Citation`) has `label`, `page`, `chunk` only.
- `apps/frontend/lib/db/schema/app.ts:73` (`messages`) stores `content` text only — no `citations` JSONB column.
- `apps/frontend/hooks/use-chat.ts` loads only `{id, role, content}` on refresh and falls back to `splitSourceFooter()` regex parsing (`apps/frontend/lib/citations.ts`).

## Detailed Design

### Backend Changes
1. Extend `Citation` in `apps/backend/app/schemas.py`:
   ```python
   class Citation(BaseModel):
       label: str
       page: int | None = None
       chunk: int | None = None
       snippet: str | None = None  # ~220-320 char supporting excerpt
       source_document_id: str | None = None  # future-proofs F09 multi-doc
   ```
2. Update `formatting.build_citations(docs, query=None)` to extract the **most relevant clean excerpt** from `doc.page_content` (prefer sentence(s) with highest query-term overlap, collapsed whitespace, capped at 320 chars with ellipses).
3. Emit the enriched `citations` array in the existing SSE `sources` event (`chat.py`). No breaking changes for older clients.

### Database & Server Changes
1. Add nullable `citations: jsonb("citations").$type<Citation[]>()` column to `messages` in `apps/frontend/lib/db/schema/app.ts` and generate a Drizzle migration.
2. Update `teeAssistantStream` / `streamChatForActor` in `apps/frontend/lib/server/workspace.ts` to capture the SSE `sources` payload alongside accumulated assistant tokens and save `citations` when persisting the assistant row.
3. Update `listMessagesForActor` to return `citations ?? []` so page reloads preserve full chunk + snippet metadata.

### Frontend Changes
1. Create a lightweight accessible popover/hovercard on citation chips in `apps/frontend/components/chat-message.tsx`:
   - Triggers on hover (`150ms` open delay to avoid noise) AND keyboard focus (`Escape` closes).
   - Displays uppercase mono header (`EXACT EXCERPT · PAGE 3, CHUNK 2`), the quoted snippet (`IBM Plex Sans`, crisp Drafting Blue border, `0px` corners), and two actions:
     - **Jump & highlight** (passes `citation.snippet` into `F01`'s `PdfViewer` / `TextViewer`).
     - **Copy quote** (copies `"<snippet>" (fileName, p. 3)`).
2. Fall back cleanly to existing `splitSourceFooter()` behavior for historical messages stored before the migration (`snippet == null`).

## Edge Cases & Failure Modes
- **Old messages with `citations = null`:** Render chips identically to today without empty popovers.
- **Stream aborted mid-way:** Still save whatever `sources` event arrived before abort so partial answers remain verifiable.
- **Inline citation chips vs. Sources footer:** Match inline `[p. 3]` tokens to the matching `Citation` object by `(page, chunk)` (fallback to `page`) so inline chips also get hover excerpts!
- **Mobile touch devices:** First tap opens the quote card (with "Jump to page" button) instead of abruptly switching tabs before the reader reads the snippet.
- **XSS safety:** Render `snippet` as plain React text, never HTML/markdown injection.

## Files to Touch
- `apps/backend/app/schemas.py`
- `apps/backend/app/services/formatting.py`
- `apps/backend/app/services/chat.py`
- `apps/frontend/lib/db/schema/app.ts` + new Drizzle migration
- `apps/frontend/lib/server/sse.ts`
- `apps/frontend/lib/server/workspace.ts`
- `apps/frontend/lib/workspace-types.ts`
- `apps/frontend/hooks/use-chat.ts`
- `apps/frontend/components/chat-message.tsx`

## Acceptance Criteria
- [ ] SSE `sources` payload includes a clean `snippet` (≤ 320 chars) for every citation.
- [ ] Assistant messages persist `citations` JSONB in Neon Postgres; refreshing the browser preserves hover snippets and chunk numbers.
- [ ] Hovering or focusing both inline `[p. X]` chips and footer source chips displays the excerpt card and works in light/dark mode.
- [ ] Clicking "Jump & highlight" navigates the viewer and passes the snippet for highlighting (`F01`).
- [ ] Legacy messages (`citations = null`) continue working cleanly.
- [ ] Backend `pytest` + frontend `tsc`, `lint`, `build`, and Playwright E2E pass.

## Cost & Risk Notes
- **$0 extra LLM cost** — snippet extraction runs deterministically on retrieved chunks already in memory.
- Slightly larger `message` rows (~1–2 KB extra JSONB per assistant turn); negligible on Neon.
