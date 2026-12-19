# F03 — Select-to-Ask Floating Action Bar

| Field | Value |
|---|---|
| **Status** | `planned` |
| **Track** | Trust & Citations |
| **Wave** | Wave 1 (Quick Win) |
| **Effort** | S (1–2 days) |
| **Impact** | 4/5 |
| **Mistral-Only** | Yes |
| **Prerequisites** | [F01](./F01-pdf-text-layer-search-highlight.md) (for PDF text selection; works immediately on `TextViewer`) |
| **Related Audit** | [Audit #1](../code-audit.md#1-pdf-text-selection-search-links--highlights-are-disabled-high) |

## Problem & Market Validation
Readers studying a dense paper or textbook don't want to highlight a confusing sentence, copy it, click into the chat box, type "explain this", and paste. Readwise Reader's "Ghostreader" and SciSpace's inline passage menu both proved that **contextual actions right at the cursor** drive far higher engagement and smoother reading flow.

## Current Codebase Reality
- `PdfViewer` (`apps/frontend/components/pdf-viewer.tsx:254`) has text layer disabled — unlocked by `F01`.
- `TextViewer` (`apps/frontend/components/text-viewer.tsx`) already renders selectable text inside `<article>`.
- `ChatComposer` (`apps/frontend/components/chat-composer.tsx`) has no way to receive a quoted passage chip or pre-filled contextual action from the viewer pane.

## Detailed Design

### Frontend UX Flow
1. Create a reusable `SelectionToolbar` component positioned near the DOM selection's `getBoundingClientRect()` (clamped inside the viewer pane, `0px` drafting corners, Prussian-slate dark surface or crisp Paper White with `1px` border).
2. Show the toolbar only when a non-empty selection (`≥ 8` chars, `≤ 2,000` chars) sits inside `PdfViewer` or `TextViewer`.
3. Actions:
   - **Explain** — immediately sends a scoped prompt: *"Explain this passage from [p. X] in plain language, anchored to the document:"* + quoted excerpt.
   - **Ask** — attaches the excerpt as a dismissible quoted context block above the `ChatComposer` textarea and focuses the input so the user can type a custom question.
   - **Copy + Cite** — copies `"<selection>" (FileName, p. X)` (or `chunk N` for non-PDFs).
   - *(Hook for `F12` later)* **Save Note** — becomes available once persistent highlights are built.
4. On mobile (`< 768px`), dock the action strip cleanly at the bottom of the document pane instead of fighting native OS copy/share popovers.
5. Automatically switch mobile tab to `chat` when **Explain** is tapped.

### Backend Note
- No new backend endpoint required for v1! Quoted passages are sent inside `ChatRequest.message`, and normal retrieval still fetches surrounding chunks for grounding.
- Optional enhancement: pass `selected_page` hint so retrieval gently boosts chunks on that page when the user asks "what does *this* refer to?".

## Edge Cases & Failure Modes
- **Guest chat limit reached:** Disable **Explain** / **Ask** with the respectful sign-in prompt while keeping **Copy + Cite** enabled.
- **Document still indexing:** Keep **Copy + Cite** enabled; show subtle disabled tooltip on AI actions until `status === "ready"`.
- **Selection dragged across scroll:** Hide or reposition toolbar on `scroll` events inside `ScrollArea` so it never floats detached over blank space.
- **Empty/whitespace selections:** Ignore cleanly; clamp overly long selections (> 2,000 chars) with a note.

## Files to Touch
- `apps/frontend/components/selection-toolbar.tsx` (new)
- `apps/frontend/components/pdf-viewer.tsx`
- `apps/frontend/components/text-viewer.tsx`
- `apps/frontend/components/document-panel.tsx`
- `apps/frontend/components/chat-composer.tsx`
- `apps/frontend/components/pdf-chat-shell.tsx`

## Acceptance Criteria
- [ ] Selecting 8+ chars inside a PDF (post-`F01`) or text document reveals the `SelectionToolbar` clamped cleanly inside the viewport.
- [ ] **Explain** sends a citation-tagged question and streams the answer; **Ask** attaches the passage chip to the composer without auto-sending.
- [ ] **Copy + Cite** copies clean text with filename and page/chunk coordinate.
- [ ] Mobile avoids colliding with native OS selection menus by docking the bar at the bottom.
- [ ] Toolbar dismisses on `Escape`, scrolling, or clicking outside.

## Cost & Risk Notes
- **$0 infra cost**; pure client UX layered on existing `/chat/stream`.
- Low risk; watch mouseup vs. `selectionchange` debounce (~120ms) so dragging feels smooth and jitter-free.
