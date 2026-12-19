# F12 — Persistent Highlights, Margin Notes & Bookmarks

| Field | Value |
|---|---|
| **Status** | `planned` |
| **Track** | Multi-Doc Workspace |
| **Wave** | Wave 3 (Core Moat) |
| **Effort** | M (1 week) |
| **Impact** | 4/5 |
| **Mistral-Only** | Yes ($0 extra LLM cost unless user clicks "Ask about notes") |
| **Prerequisites** | [F01](./F01-pdf-text-layer-search-highlight.md) & [F03](./F03-select-to-ask-bar.md) |
| **Related Audit** | None (retention & study-environment moat) |

## Problem & Market Validation
Readwise Reader and Anara prove that users stay loyal to reading tools that **remember their thinking** — not just their chat log. Right now, if a student finds a crucial quote or wants to jot down a reaction on page 17, they have to copy it out to Notion or Obsidian. Persistent highlights, bookmarks, and margin notes transform Bookify from a disposable Q&A tab into a sticky study workbench.

## Current Codebase Reality
- `apps/frontend/components/document-panel.tsx` has two tabs: `PDF` (or format label) and `Insights`.
- No `highlight`, `note`, or `bookmark` tables exist in `apps/frontend/lib/db/schema/app.ts`.
- `F03`'s selection toolbar creates the exact entry point needed to save highlights with one click.

## Detailed Design

### Database Schema (`apps/frontend/lib/db/schema/app.ts`)
```ts
// highlight table
id: uuid().primaryKey().defaultRandom(),
documentId: text().notNull(),
ownerType: ownerTypeEnum().notNull(),
ownerId: text().notNull(),
page: integer(),          // null for non-PDF
chunk: integer(),         // 1-based for text docs
quote: text().notNull(),
note: text(),             // optional user margin note
color: text().notNull().default("blue"), // blue | amber | green | slate
createdAt: timestamp().notNull().defaultNow(),
updatedAt: timestamp().notNull().defaultNow()
```
Index on `(ownerType, ownerId, documentId)`.

### Frontend UX
1. Add **Save Highlight** + optional color dots and quick-note input to `F03`'s `SelectionToolbar`.
2. Add a **Bookmark page** icon button in `PdfViewer`'s toolbar for quick page pinning without selecting text.
3. Add a third compact tab **`Notes`** (with count badge) in `DocumentPanel` alongside `PDF` and `Insights`:
   - Filter by color/tag or search notes.
   - Click any highlight card to jump the viewer to `(page, chunk)` and highlight `quote`.
   - Edit/delete margin notes inline.
   - **"Ask about my notes"** button sends all selected notes into chat (e.g., *"Synthesize these highlights into an exam cheat sheet"*).
   - **"Export Notes (MD)"** downloads clean Markdown ready for Obsidian/Notion (with page refs!).

## Edge Cases & Failure Modes
- **Guest → user claim:** Update `claimGuestResources()` in `apps/frontend/lib/server/actor.ts` to also reassign `highlight` rows when a guest signs in so saved notes are never stranded!
- **Document deleted:** Cascade-delete `highlight` rows inside the same transaction in `deleteDocumentForActor()`.
- **Very long quotes:** Cap `quote` at 4,000 chars server-side and `note` at 4,000 chars.
- **Persistent paint inside PDF:** Highlight saved quotes softly when rendering a page that has highlights (`F01` text-layer matcher).

## Files to Touch
- `apps/frontend/lib/db/schema/app.ts` + Drizzle migration
- `apps/frontend/lib/server/actor.ts` (`claimGuestResources`)
- `apps/frontend/lib/server/workspace.ts` (cascade delete)
- `apps/frontend/app/api/documents/[documentId]/highlights/route.ts` (new)
- `apps/frontend/components/selection-toolbar.tsx` (`F03`)
- `apps/frontend/components/notes-panel.tsx` (new)
- `apps/frontend/components/document-panel.tsx`
- `apps/frontend/components/pdf-viewer.tsx`

## Acceptance Criteria
- [ ] Highlighting text in a PDF or text doc saves a persistent highlight + optional note in Neon.
- [ ] Notes survive browser refresh and appear in the **Notes** tab with clickable page jumps.
- [ ] Exporting notes generates clean Markdown formatted cleanly for Obsidian/Notion.
- [ ] Guest highlights transfer cleanly upon signup/login; deleting a document purges its highlights.
- [ ] "Ask about my notes" populates/sends a synthesis prompt using saved excerpts.

## Cost & Risk Notes
- **$0 extra API cost**; pure Postgres + frontend study UX.
- Strong synergy with `F13` (turn highlights straight into flashcards!) and `F17` (export study packs).
