# F01 — PDF Text Layer, Search & Citation Highlighting

| Field | Value |
|---|---|
| **Status** | `done` |
| **Track** | Trust & Citations |
| **Wave** | Wave 1 (Quick Win) |
| **Effort** | S (1–3 days) |
| **Impact** | 5/5 |
| **Mistral-Only** | Yes (pure frontend + existing chunks) |
| **Prerequisites** | None (pairs closely with `F02` for snippet matching and `F03` for selection bar) |
| **Related Audit** | [Audit #1](../code-audit.md#1-pdf-text-selection-search-links--highlights-are-disabled-high) |

## Problem & Market Validation
Users across Reddit and Hacker News consistently complain about "black-box PDF viewers" that tell you a page number but force you to scan the entire page to find the sentence. Bookify currently disables both the PDF text layer and annotation layer, so readers cannot select text, copy quotes, press `Ctrl+F` inside a PDF, click TOC links, or see highlighted evidence. NotebookLM, Anara, and SciSpace treat passage-level highlighting as table stakes.

## Current Codebase Reality
- `apps/frontend/components/pdf-viewer.tsx:254-255` passes `renderTextLayer={false}` and `renderAnnotationLayer={false}`.
- Only a single `<Page pageNumber={page} />` is mounted at a time (no continuous scroll mode or in-PDF find bar).
- `apps/frontend/app/globals.css` does not yet style `react-pdf` text/annotation layer highlights to match Drafting Vellum (`0px` radius, Drafting Blue accent).

## Detailed Design

### Frontend Changes
1. **Enable layers & styles**
   - Switch `renderTextLayer={true}` and `renderAnnotationLayer={true}` in `PdfViewer`.
   - Import `react-pdf/dist/Page/TextLayer.css` and `react-pdf/dist/Page/AnnotationLayer.css` cleanly and override selection/highlight colors in `globals.css` so they fit both light and dark modes (Drafting Blue translucent highlight for active citation matches, neutral slate tint for search hits).
   - Respect `DESIGN.md`: `0px` corners on search bar, match counter, and toolbar controls.
2. **In-PDF Find (`Ctrl+F` / Search button)**
   - Add a compact collapsible search strip inside the `PdfViewer` bottom/top bar (only active when the PDF pane is focused or button clicked — do not hijack global browser find unexpectedly).
   - Search cached `pdfData` text via `page.getTextContent()` (lazy per-page with cancellation), jump to page, highlight matching spans, and show `match X / Y` in `IBM Plex Mono` `tabular-nums`.
3. **Citation Passage Highlighting**
   - Accept optional `highlightText?: string | null` prop on `PdfViewer` (populated by `F02` snippet or chunk text).
   - Normalize whitespace + hyphenated line breaks (`"shared-\nworkspaces"` → `"sharedworkspaces"`) when matching against the rendered page's text-layer `<span>` nodes, apply a temporary `data-citation-hit` class, and scroll the hit into view inside `ScrollArea`.
   - Clear/fade the focus highlight gracefully when the user changes pages manually.
4. **Optional Continuous Scroll Mode**
   - Add a compact toggle (`Single page` / `Scroll`) in the viewer toolbar. In Scroll mode, render pages lazily via `IntersectionObserver` so 200-page PDFs stay fast and light on memory.
   - Add `ArrowLeft` / `ArrowRight` (or `j` / `k`) keyboard page navigation when focus is not inside an input/textarea.

### Optional Backend Upgrade (pairs with F04)
- When `F04` stores paragraph-level bounding boxes (`bbox`) from `mistral-ocr-4-1`, `PdfViewer` can overlay pixel-exact rectangle highlights even on scanned PDFs whose native text layer is missing or noisy.

## Edge Cases & Failure Modes
- **Scanned PDFs with no text layer:** Text-layer highlight finds 0 spans — degrade cleanly to jumping to the right page without showing an error.
- **Line-wrapped / ligature PDF text (`fi`, `fl`, soft hyphens):** Normalize Unicode NFKC, ligatures, and collapsed whitespace before fuzzy substring matching.
- **Zoom / resize redraws:** Re-apply highlight class in `onRenderSuccess` so zooming doesn't wipe the active citation mark.
- **Large PDFs (150+ pages):** Never eagerly call `getTextContent()` on all pages on mount; run search incrementally or cache results per `(documentId, page)`.
- **Performance:** Keep PDF worker caching (`lib/pdf-cache.ts`) intact; measure switching latency with `e2e/workspace.spec.ts`.

## Files to Touch
- `apps/frontend/components/pdf-viewer.tsx`
- `apps/frontend/components/document-panel.tsx`
- `apps/frontend/components/pdf-chat-shell.tsx`
- `apps/frontend/app/globals.css`
- `apps/frontend/lib/citations.ts`

## Acceptance Criteria
- [x] Users can select and copy text directly from any digital PDF in `PdfViewer`.
- [x] Internal PDF links and external annotations are clickable (`target="_blank"` + `rel="noreferrer"`).
- [x] Clicking a citation chip scrolls to the page AND highlights matching excerpt text when a snippet is provided (with Drafting Blue frame pulse fallback until `F02` populates snippets).
- [x] In-PDF search navigates matches across pages with tabular `X / Y` counts and works in light & dark mode.
- [x] Keyboard navigation works without firing while typing in the chat composer or URL dialog.
- [x] Scanned PDFs degrade gracefully to page-level jump.
- [x] `npx tsc --noEmit`, `npm run lint`, `npm run build`, and Playwright workspace E2E pass.

> **Follow-up:** Optional continuous scroll mode (`Single page` / `Scroll` with `IntersectionObserver`) was intentionally deferred to a separate follow-up PR (`F01b`) to keep this change focused and low-risk.

## Cost & Risk Notes
- **$0 extra API cost** — runs 100% client-side with the existing `pdfjs-dist` worker.
- Main risk is CSS misalignment of the `react-pdf` text layer at fractional zoom levels; verify at `0.6x`, `1x`, `1.4x`, and `2.0x`.
