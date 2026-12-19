# F13 — Interactive Flashcards (SM-2) + Anki Export

| Field | Value |
|---|---|
| **Status** | `planned` |
| **Track** | Active Learning |
| **Wave** | Wave 3 (Big Differentiator) |
| **Effort** | M (1 week) |
| **Impact** | 4/5 |
| **Mistral-Only** | Yes (uses Mistral Structured Outputs / JSON Schema) |
| **Prerequisites** | [F07](./F07-map-reduce-cited-insights.md) recommended (whole-doc coverage + citations); integrates cleanly with [F12](./F12-persistent-highlights-notes.md) |
| **Related Audit** | None (retention & active-recall differentiator) |

## Problem & Market Validation
Bookify's `PRODUCT.md` names **students and researchers** as its primary audience. Right now `DocumentInsights` renders a passive 3-question `Quick quiz` with a show/hide toggle and no grading, progress saving, or export. NotebookLM's Studio panel proved interactive **Flashcards & Quizzes** (with difficulty controls, cited "Explain" buttons, and progress tracking) drive huge repeat study sessions.

## Current Codebase Reality
- `apps/backend/app/services/insights.py`: generates up to 3–5 quiz items (`{question, answer}`) from only the first 12,000 characters, with no page citation or difficulty level.
- `apps/frontend/components/document-insights.tsx`: client-side `openAnswers` state resets on every refresh; no deck export.

## Detailed Design

### Database Schema (`apps/frontend/lib/db/schema/app.ts`)
- `flashcard` table:
  - `id (uuid)`, `document_id (text)`, `owner_type`, `owner_id`, `front (text)`, `back (text)`, `page (integer, nullable)`, `chunk (integer, nullable)`, `snippet (text, nullable)`, `difficulty (text: easy|medium|hard)`
  - Lightweight SM-2 fields: `reps (int default 0)`, `interval_days (real default 0)`, `ease (real default 2.5)`, `due_at (timestamptz default now())`, `last_reviewed_at (timestamptz)`

### Backend (`apps/backend/app/services/insights.py` or `study.py`)
1. `POST /documents/{document_id}/flashcards/generate` accepting `{ count: 10..20, difficulty: "easy"|"medium"|"hard", focus: "whole_doc"|"highlights", highlights?: [...] }`.
2. Sample chunks evenly across the entire document (reusing `F07` windowing!) so cards cover chapters 1 through N.
3. Strict JSON schema returns `{ front, back, page, chunk, snippet }` for every card.

### Frontend (`apps/frontend/components/flashcards-panel.tsx` — new, inside Insights/Studio)
1. **Deck Review Mode:** clean `0px` flip-card (`Space` to flip, `1/2/3/4` for `Again / Hard / Good / Easy`).
2. **Due Count:** tabular mono badge (`7 DUE TODAY`).
3. **Cited "Explain why":** button jumps directly to the card's `(page, chunk)` or sends a quick tutoring question into chat (`F08` tutor mode!).
4. **Manual Edit / Delete** + **Add card from highlight** (connects with `F12`).
5. **1-Click Anki Export (`.csv`):** tab/comma-separated `Front\tBack\tTags` including `Source: FileName, p. X` so students can drop cards directly into Anki!

## Edge Cases & Failure Modes
- **Guest → user claim:** Transfer `flashcard` rows inside `claimGuestResources()` (`actor.ts`).
- **Document deleted:** Cascade-delete `flashcard` rows in `deleteDocumentForActor()`.
- **Malformed/duplicate cards:** Dedupe near-identical fronts before persisting.
- **CSV injection safety:** Prefix cells starting with `=`, `+`, `-`, `@` carefully or quote properly for spreadsheet apps.

## Files to Touch
- `apps/backend/app/services/study.py` (new) or `insights.py`
- `apps/backend/app/routers/documents.py`
- `apps/frontend/lib/db/schema/app.ts` + Drizzle migration
- `apps/frontend/lib/server/actor.ts` & `workspace.ts`
- `apps/frontend/app/api/documents/[documentId]/flashcards/**` (new)
- `apps/frontend/components/flashcards-panel.tsx` (new)
- `apps/frontend/components/document-insights.tsx`

## Acceptance Criteria
- [ ] User generates 10–20 cited flashcards covering the whole document (or saved highlights) with chosen difficulty.
- [ ] Flipping and rating cards (`Again/Hard/Good/Easy`) updates SM-2 `due_at` and persists across reloads.
- [ ] Keyboard shortcuts (`Space`, `1`–`4`) work smoothly during active review.
- [ ] "Explain why" opens the cited source page/snippet.
- [ ] Export downloads a valid Anki-importable `.tsv`/`.csv` file with page references.

## Cost & Risk Notes
- One generation call (~$0.002–$0.01 on Mistral depending on doc size); all review scheduling runs purely in Postgres/client at $0.
