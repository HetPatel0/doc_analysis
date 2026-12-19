# F08 — Answer Modes, Doc-Aware Starters & Follow-Up Chips

| Field | Value |
|---|---|
| **Status** | `planned` |
| **Track** | RAG & AI Quality |
| **Wave** | Wave 1 (Quick Win) |
| **Effort** | S (1–3 days) |
| **Impact** | 4/5 |
| **Mistral-Only** | Yes |
| **Prerequisites** | None (synergizes with [F07](./F07-map-reduce-cited-insights.md) for tailored starters) |
| **Related Audit** | None (UX & pedagogy upgrade) |

## Problem & Market Validation
Bookify currently shows the same 3 hardcoded starter prompts (`"Summarize this document"`, `"List the key action items"`, `"Explain the main argument"`) on every upload — whether it's a novel, API reference, or calculus textbook. Meanwhile, NotebookLM's **Learning Guide** tutoring mode became a favorite feature for students because it coaches step-by-step instead of spoiling the answer. Power users also switch between *Concise* (fast lookup), *Deep Dive* (detailed breakdown), and *Quote-Only* (strict verbatim evidence for legal/academic verification).

## Current Codebase Reality
- `apps/frontend/components/chat-composer.tsx:7-11` hardcodes `STARTER_PROMPTS`.
- `apps/backend/app/dependencies.py:39` (`get_prompt`) uses a single fixed system prompt with no mode parameter.
- `apps/backend/app/schemas.py` (`ChatRequest`) has only `{ document_id, message, history }`.
- No follow-up suggestions appear beneath assistant replies.

## Detailed Design

### Backend Changes
1. **Answer Modes (`schemas.py`, `dependencies.py`, `chat.py`)**
   - Add optional `mode: Literal["balanced", "concise", "deep", "tutor", "quote_only", "eli5"] = "balanced"` to `ChatRequest`.
   - Keep the core grounding & refusal contract in `get_prompt()` identical across every mode, and append a crisp 2–4 line style directive:
     - `concise`: ≤ 4 sentences or tight bullets, citation per claim.
     - `deep`: structured headings, nuance, edge cases, exact figures.
     - `tutor` (Socratic Learning Guide): guide the student with probing questions and hints; never dump the full solution immediately unless asked.
     - `quote_only`: answer strictly using verbatim quoted excerpts + `[p. X, chunk Y]`.
     - `eli5`: plain language analogies grounded strictly in the retrieved context.
2. **Document-Aware Starters (`insights.py`)**
   - Add `"suggested_questions": ["...", "...", "..."]` (3 specific, intriguing questions answerable by the document) to the existing `insights.py` JSON output — **zero extra LLM call**.
3. **Follow-Up Chips (`chat.py`)**
   - Option A (cheapest, zero extra latency): ask Mistral to emit or run a tiny post-`done` non-blocking call returning 2–3 concise follow-up questions in an SSE `followups` event.
   - Make follow-ups toggleable via `RAG_FOLLOWUPS_ENABLED=true` so latency-sensitive deploys can turn it off cleanly.

### Frontend Changes
1. **Composer Mode Selector (`chat-composer.tsx`):**
   - Place a minimal `0px` mode dropdown/pill strip inside the bottom bar next to the filename (`Balanced` · `Concise` · `Deep` · `Tutor` · `Quotes` · `ELI5`). Persist last chosen mode in `localStorage`.
2. **Dynamic Starters:** Render `document.suggestedQuestions` when non-empty; fall back to `STARTER_PROMPTS` while insights are still pending.
3. **Follow-Up Chips:** Display 2–3 sharp bordered chips below the latest assistant message (clickable to send immediately, respecting guest chat limit).

## Edge Cases & Failure Modes
- **Follow-up generation fails or times out:** Fail silently after `done` so the answer itself is never flagged as errored!
- **Guest limit reached:** Disable clicking starter/follow-up chips or prompt login cleanly.
- **Refusal answers (`"I could not find the answer..."`):** Suppress follow-up chips or suggest *"Try rephrasing with keywords from the table of contents"*.
- **Eval baseline:** Keep `mode="balanced"` as default so `scripts/rag_eval.py` numbers stay 100% comparable.

## Files to Touch
- `apps/backend/app/schemas.py`
- `apps/backend/app/dependencies.py`
- `apps/backend/app/services/chat.py`
- `apps/backend/app/services/insights.py`
- `apps/frontend/components/chat-composer.tsx`
- `apps/frontend/components/chat-panel.tsx`
- `apps/frontend/components/chat-message.tsx`
- `apps/frontend/hooks/use-chat.ts`
- `apps/frontend/lib/workspace-types.ts`

## Acceptance Criteria
- [ ] All 6 modes change answer style cleanly while keeping source citations and the refusal sentence intact.
- [ ] Uploaded documents replace generic starters with 3 document-specific questions once insights finish.
- [ ] Follow-up chips appear below the latest non-refusal reply and never break or delay token streaming.
- [ ] Default `balanced` mode preserves `rag_eval.py` baseline.

## Cost & Risk Notes
- Document-aware starters: **$0 extra** (piggybacks on existing `insights.py` call).
- Mode selector: **$0 extra** (short system prompt addendum).
- Follow-ups: tiny optional LLM call (~150 tokens total) after `done`; disableable via env flag.
