# F17 — Export Study Packs (MD/PDF/BibTeX) & Share Links

| Field | Value |
|---|---|
| **Status** | `planned` |
| **Track** | Formats & Scale |
| **Wave** | Wave 3 (Phase 5 Growth) |
| **Effort** | S (2–3 days) |
| **Impact** | 3/5 |
| **Mistral-Only** | Yes ($0 extra LLM cost) |
| **Prerequisites** | Wave 0 / `PLAN.md` Phase 4 exit criteria; [F02](./F02-citation-hover-quote-cards.md) makes shared citations much richer |
| **Related Audit** | Aligns directly with `PLAN.md` Phase 5.2 |

## Problem & Market Validation
Study and research work does not stay trapped inside one browser tab. Users want to export their chat thread, summary, quiz, or highlights cleanly into **Markdown** (for Obsidian/Notion), **printable PDF**, or **BibTeX** citations — and share a clean read-only link with classmates, study groups, or coworkers. Read-only shared answers with clickable proof snippets are also one of the lowest-cost organic growth loops available for Bookify.

## Current Codebase Reality
- `apps/frontend/components/chat-message.tsx` has a per-message Copy button only.
- No export menu exists for full threads or Document Insights.
- No `shared_link` table or `/s/[token]` route exists yet.

## Detailed Design

### Client/Server Exports
1. **Export Markdown (`.md`)** — pure client builder exporting:
   - Header metadata (title, source kind, date, optional BibTeX stub).
   - Insights section (summary, key points, action items, quiz).
   - Saved highlights/notes (`F12`, if present).
   - Full chat transcript with quoted citation references (`> "excerpt..." — p. 4`).
2. **Export Printable PDF** — clean `@media print` stylesheet rendering a crisp black-on-white Drafting Vellum study sheet via `window.print()` (zero heavy headless-Chrome dependency on serverless!).
3. **Copy BibTeX / APA** — best-effort bibliographic block from document metadata (`title`, `url` if imported, `createdAt`).

### Read-Only Share Links (`PLAN.md` Phase 5.2)
1. Drizzle table `shared_link`:
   - `id (uuid)`, `token (text unique — crypto random 128-bit base64url)`, `owner_type`, `owner_id`, `document_id (text)`, `thread_id (uuid, nullable)`, `include_insights (bool)`, `include_notes (bool default false)`, `revoked_at (timestamptz, nullable)`, `expires_at (timestamptz, nullable)`, `created_at`.
2. Next.js SSR route `apps/frontend/app/s/[token]/page.tsx`:
   - Never exposes the raw uploaded file by default (privacy-safe!) — shows document title, insights, read-only conversation, and **inline quoted citation snippets** (`F02`) so anyone clicking a link immediately experiences Bookify's verifiable quality.
   - Footer CTA: *"Analyze your own PDFs with citations — Try Bookify"*.
   - Check `revoked_at IS NULL` and `expires_at > now()`, returning clean `404` otherwise. Add `noindex` robots header by default.
3. Share dialog lets the owner toggle public access on/off, choose expiration (`7d / 30d / never`), copy URL, or revoke immediately.

## Edge Cases & Failure Modes
- **Private/confidential documents:** Explicit warning text in Share dialog (*"Anyone with this link can read the shared Q&A and quoted excerpts — raw PDF stays private."*).
- **Revocation race:** Check `revoked_at` live on SSR request (`cache: "no-store"` or short revalidation) so revoked links stop working immediately.
- **Unauthenticated viewers hitting `/s/[token]`:** Never consume guest limits or create guest cookies on read-only share pages!

## Files to Touch
- `apps/frontend/lib/db/schema/app.ts` + Drizzle migration
- `apps/frontend/lib/export.ts` (new — MD/BibTeX builders)
- `apps/frontend/app/api/shares/route.ts` & `[token]/route.ts` (new)
- `apps/frontend/app/s/[token]/page.tsx` (new)
- `apps/frontend/components/share-dialog.tsx` (new)
- `apps/frontend/components/chat-panel.tsx`, `document-insights.tsx`
- `apps/frontend/app/globals.css` (`@media print` rules)

## Acceptance Criteria
- [ ] Full chat + insights export downloads valid `.md` and prints cleanly via `@media print`.
- [ ] Owner creates a `/s/[token]` link, opens it in an incognito window, sees read-only Q&A + citation quote cards without needing login or consuming guest quota.
- [ ] Raw PDF file URL remains auth-protected and inaccessible via the share token.
- [ ] Revoking the link immediately returns 404.

## Cost & Risk Notes
- **$0 extra API cost**; pure Postgres + Next.js SSR.
- High privacy sensitivity — default `include_notes = false` and never leak raw file bytes publicly.
