# F11 — Library Search, Multi-Thread Chats & `Cmd+K` Palette

| Field | Value |
|---|---|
| **Status** | `planned` |
| **Track** | Multi-Doc Workspace |
| **Wave** | Wave 2 (Core Moat) |
| **Effort** | M (1 week) |
| **Impact** | 4/5 |
| **Mistral-Only** | Yes ($0 extra LLM cost) |
| **Prerequisites** | None (makes `F09` Notebooks much cleaner to ship) |
| **Related Audit** | None (workflow scalability upgrade) |

## Problem & Market Validation
Once a signed-in user has 10–30 uploaded documents and dozens of questions, Bookify's flat library list and single endless chat thread per document become frustrating to navigate. Users want to:
- Rename messy filenames (e.g. `29102026081614AM.pdf` → `Q3 Operating Agreement`), filter by type/status, and sort by recent/name.
- Start a **fresh chat thread** on the same document (e.g. *"Exam Prep"* vs. *"Citation Check"*) without cluttering history.
- Navigate fast from the keyboard (`Cmd+K` / `Ctrl+K`) — fitting Bookify's precision drafting-tool aesthetic.

## Current Codebase Reality
- `apps/frontend/components/doc-sidebar.tsx`: flat list with no search input, sort dropdown, rename action, or thread switcher.
- `apps/frontend/lib/db/schema/app.ts:73`: `messages` references `document_id` directly; no `thread` table exists.
- `apps/frontend/hooks/use-chat.ts`: loads the single latest 200 messages per `document_id`.

## Detailed Design

### Database Schema
1. Add `chat_thread` table:
   - `id (uuid)`, `document_id (text, nullable for notebook threads in F09)`, `notebook_id (uuid, nullable)`, `owner_type`, `owner_id`, `title (text)`, `created_at`, `updated_at`.
2. Add nullable `thread_id (uuid)` on `messages` (backfill migration: create one `"Main chat"` thread per existing document with messages and attach existing rows).
3. Add optional `display_name` or allow updating `fileName` cleanly on `documents` (keeping backend upload path intact!).

### Frontend UX
1. **Sidebar controls (`doc-sidebar.tsx`):**
   - Compact search box filtering by title/format (`PDF`, `DOCX`, `URL`, `MD`).
   - Sort toggle (`Recent` · `A–Z` · `Most chatted`).
   - Inline rename action (`Pencil` / double-click) updating `documents.display_name` via `PATCH /api/documents/[documentId]`.
2. **Thread switcher (`chat-panel.tsx` header):**
   - Compact dropdown / `+ New thread` icon button in the 52px chat header.
   - Auto-title new threads from the first user prompt (truncated cleanly at ~42 chars — no LLM call needed!).
   - Allow deleting/renaming threads.
3. **`Cmd+K` Command Palette (`command-palette.tsx` — new):**
   - Instant client-side fuzzy filter over:
     - Switch document / notebook
     - Jump to page (`p 14`)
     - New chat thread / switch thread
     - Switch answer mode (`F08`)
     - Upload file / Import URL / Toggle theme / Switch to Insights tab
   - Sharp `0px` Drafting Vellum modal, zero bloat dependencies (simple accessible dialog + keyboard arrows).

## Edge Cases & Failure Modes
- **Backfill compatibility:** Keep `listMessagesForActor(actor, documentId)` falling back cleanly when `thread_id` is omitted so existing API tests/clients keep passing.
- **Guest users:** Single doc + 3 chats means guests don't need clutter; hide multi-thread controls or show gently as a signed-in benefit.
- **`Cmd+K` conflicts:** Ignore when modifier combos like `Ctrl+Shift+K` are pressed; always trap focus and close on `Escape`.

## Files to Touch
- `apps/frontend/lib/db/schema/app.ts` + Drizzle migration
- `apps/frontend/app/api/documents/[documentId]/route.ts` (`PATCH` rename)
- `apps/frontend/app/api/documents/[documentId]/threads/route.ts` (new)
- `apps/frontend/lib/server/workspace.ts`
- `apps/frontend/hooks/use-chat.ts`
- `apps/frontend/components/doc-sidebar.tsx`
- `apps/frontend/components/chat-panel.tsx`
- `apps/frontend/components/command-palette.tsx` (new)

## Acceptance Criteria
- [ ] Users can filter, sort, and rename documents in the library rail; renames persist across reloads without breaking backend file paths.
- [ ] Users can create, switch, rename, and delete multiple chat threads per document.
- [ ] Existing conversations migrate intact into a default thread per document.
- [ ] `Cmd+K` / `Ctrl+K` opens the palette, switches documents/tabs/themes via keyboard only, and closes on `Escape`.

## Cost & Risk Notes
- **$0 extra API cost**; pure Postgres + frontend craft.
