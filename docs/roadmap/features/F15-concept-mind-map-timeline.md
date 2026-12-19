# F15 — Interactive Concept Mind Map & Timeline

| Field | Value |
|---|---|
| **Status** | `planned` |
| **Track** | Active Learning |
| **Wave** | Wave 3 (Big Differentiator) |
| **Effort** | M (1 week) |
| **Impact** | 4/5 |
| **Mistral-Only** | Yes (uses Mistral Structured Outputs / JSON Schema) |
| **Prerequisites** | [F07](./F07-map-reduce-cited-insights.md) recommended for whole-doc accuracy |
| **Related Audit** | None (spatial visual learning differentiator) |

## Problem & Market Validation
Dense whitepapers, textbooks, history readings, and legal cases click significantly faster **spatially or chronologically** than in a linear scrolling chat log. Google NotebookLM's Mind Maps and Timeline reports quickly became top-used Studio outputs because readers can grasp the entire structure of a document in 10 seconds and drill straight into any branch.

## Current Codebase Reality
- `apps/frontend/components/document-panel.tsx` displays only linear document text/PDF and vertical bullet lists in `DocumentInsights`.
- No graph/timeline extraction endpoint or visual renderer exists.

## Detailed Design

### Backend (`apps/backend/app/services/study.py` or `insights.py`)
1. `POST /documents/{document_id}/visual/generate` with `{ kind: "mind_map" | "timeline" }`.
2. **Mind Map JSON schema:**
   ```json
   {
     "root": {
       "id": "n0", "label": "...", "summary": "...", "page": 1,
       "children": [{ "id": "n1", "label": "...", "summary": "...", "page": 4, "children": [] }]
     }
   }
   ```
   Cap depth at `3` levels and `~24` nodes so the map stays scannable (never a spaghetti hairball!).
3. **Timeline JSON schema:** ordered array of `{ date_label, title, description, page, chunk }`.
4. Store generated JSON in `document_index` (or separate `document_artifact` table keyed by `(document_id, kind)`) so reopening is instant and costs $0.

### Frontend (`apps/frontend/components/concept-map.tsx` — new)
- **Zero bloated graph libraries needed:** render a crisp deterministic horizontal collapsible SVG tree (for Mind Map) and hairline vertical spine (for Timeline), styled natively in Bookify's `0px` Drafting Vellum & Drafting Blue system (`light` and `dark` mode safe via CSS variables).
- **Interactive actions on any node/event:**
  - Click node to expand/collapse children and inspect its 1-line summary.
  - **Jump to p. X** navigates the `DocumentPanel` directly to the supporting page.
  - **Explore in chat** pre-fills/sends `"Explain '<node.label>' in detail using citations."`.
- **Export SVG / Markdown Outline** button.

## Edge Cases & Failure Modes
- **Non-chronological document asked for a Timeline:** Return a clean empty state (*"No chronological events detected in this document — try Mind Map instead."*) rather than inventing dates!
- **Malformed JSON / cycle in tree:** Validate schema server-side with Pydantic, enforce unique node IDs, and reject/truncate depth > 3.
- **Mobile screens:** Support horizontal drag/scroll with `overflow-x: auto` and collapsible branches (start depth 2 collapsed on narrow widths).

## Files to Touch
- `apps/backend/app/services/insights.py` (or `study.py`)
- `apps/backend/app/routers/documents.py`
- `apps/frontend/app/api/documents/[documentId]/visual/route.ts` (new)
- `apps/frontend/components/concept-map.tsx` (new)
- `apps/frontend/components/document-insights.tsx` (or Studio sub-tabs)

## Acceptance Criteria
- [ ] User generates a Mind Map (≤ 3 levels, crisp SVG tree) or Timeline on demand, persisted in Postgres.
- [ ] Clicking any node shows its summary, offers **Jump to p. X**, and offers **Explore in chat**.
- [ ] Documents with no dates produce an honest empty state for Timeline.
- [ ] Light/dark themes and mobile scrolling look clean with zero clipping.
- [ ] Users can export the Mind Map as SVG or indented Markdown.

## Cost & Risk Notes
- One structured JSON call per document per visual type (~$0.002–$0.008 on Mistral), cached permanently until regenerated.
