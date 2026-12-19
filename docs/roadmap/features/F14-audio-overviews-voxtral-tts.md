# F14 — Audio Overviews & Read-Aloud (Mistral Voxtral TTS 3)

| Field | Value |
|---|---|
| **Status** | `planned` |
| **Track** | Active Learning |
| **Wave** | Wave 3 (Big Differentiator) |
| **Effort** | L (2–3 weeks) |
| **Impact** | 5/5 |
| **Mistral-Only** | Yes (`Voxtral Mini TTS 3` — zero new AI vendor!) |
| **Prerequisites** | [F07](./F07-map-reduce-cited-insights.md) (whole-doc digests) & [F18](./F18-object-storage-worker-queue.md) (R2/S3 MP3 storage) |
| **Related Audit** | None (viral NotebookLM-parity feature) |

## Problem & Market Validation
Audio Overviews were NotebookLM's single most viral breakout feature — turning dense 60-page PDFs into digestible podcast briefings people listen to while commuting, walking, or reviewing before exams. Most competitors either ignore audio or bolt on expensive 3rd-party TTS vendors (ElevenLabs, OpenAI). Because Mistral now ships **Voxtral Mini TTS 3** (`$13.00 / 1M chars` = `$0.013 / 1k chars`, preset voices, pace/emotion tags, streaming), Bookify can ship **both** Read-Aloud and 2-host Audio Overviews **without adding a single new AI provider**.

## Current Codebase Reality
- No audio generation, player UI, or object storage exists today.
- `apps/backend/app/config.py` already configures `MISTRAL_API_KEY`.
- `apps/backend/requirements.txt` pins `mistralai==2.10.1` (check SDK support for Voxtral `/v1/audio/speech` or use direct HTTPS call with `requests` / `httpx`).

## Detailed Design

### Backend (`apps/backend/app/services/audio.py` — new)
1. **Formats supported:**
   - **Briefing (single host, ~2 min):** crisp executive walkthrough.
   - **Deep Dive (two hosts, ~5 min):** conversational back-and-forth explaining nuance, trade-offs, and concrete examples.
   - **Answer Read-Aloud:** lightweight button on any chat answer (`ChatMessage`) streaming TTS directly.
2. **Script → Chapters → MP3 Pipeline:**
   - Feed `F07` whole-doc digests/chunks into Mistral chat with strict JSON schema:
     ```json
     {
       "title": "...",
       "turns": [
         { "speaker": "host_a", "text": "...", "page": 3, "emotion": "calm" },
         { "speaker": "host_b", "text": "...", "page": 5, "emotion": "curious" }
       ]
     }
     ```
   - Synthesize each turn via `Voxtral Mini TTS 3` using two distinct preset voices.
   - Concatenate audio segments (pure-byte MP3 concat if uniform CBR/sample rate, or `ffmpeg` if available in Railway image), track exact millisecond offset per turn to build **synced chapter timestamps** mapped to PDF pages!
   - Upload final MP3 to R2/S3 (`F18`), persist metadata row (`audio_overview`: `id`, `document_id`, `format`, `status`, `audio_url`, `duration_ms`, `chapters jsonb`, `transcript jsonb`).
3. **Async Job Lifecycle:** Run off the request thread (same pattern as indexing / `F18` worker) with status states `queued → scripting → synthesizing → ready | failed`.

### Frontend (`apps/frontend/components/audio-player.tsx` — new)
- Sharp `0px` Drafting-Vellum docked mini-player at the bottom of the Insights/Studio pane:
  - Play/Pause, `1x / 1.25x / 1.5x / 2x` speed toggle, seek bar with chapter ticks, download MP3.
  - Clicking a chapter or live transcript turn jumps the PDF viewer to its exact `page`!
- Keep `AudioOverview` generation explicitly **on-demand** (user clicks "Generate Audio Overview") so uploads never burn TTS credits unexpectedly.

## Edge Cases & Failure Modes
- **Mistral 402/429 quota or timeout mid-synthesis:** Retry transient 429s with backoff; mark `status = failed` with clear error & Retry button; never affect the underlying document's `ready` status.
- **Unbounded generation cost:** Cap script length (e.g., `6,000` chars max ≈ 6 minutes ≈ `$0.08`!), rate-limit generations per user/day, and gate behind signed-in / Pro tier (`PLAN.md` Phase 5.1).
- **Voice/model deprecation:** Read `VOXTRAL_TTS_MODEL`, `VOXTRAL_VOICE_A`, `VOXTRAL_VOICE_B` from env vars (`config.py`) — never hardcode deprecated model snapshots!

## Files to Touch
- `apps/backend/app/config.py`
- `apps/backend/app/services/audio.py` (new)
- `apps/backend/app/routers/documents.py`
- `apps/frontend/lib/db/schema/app.ts` + Drizzle migration
- `apps/frontend/app/api/documents/[documentId]/audio/route.ts` (new)
- `apps/frontend/components/audio-player.tsx` (new)
- `apps/frontend/components/document-insights.tsx`
- `apps/frontend/components/chat-message.tsx` (optional Read-Aloud icon)

## Acceptance Criteria
- [ ] User clicks "Generate Audio Overview", watches status progress cleanly, and plays the generated MP3 inside Bookify.
- [ ] Seeking or clicking a chapter/transcript line jumps the PDF viewer to the matching source page.
- [ ] Playback speed (`1x`–`2x`) and MP3 download work in Chrome, Firefox, and Safari (Range-capable streaming via `F18`).
- [ ] Failure during TTS leaves the document `ready` and offers a clean Retry button.
- [ ] Config exposes model/voice IDs via env vars; script char cap bounds worst-case cost.

## Cost & Risk Notes
- Verified pricing: **$13.00 / 1M chars** → a 5-min (~4,500-char) episode costs **~$0.06** (+ tiny chat scripting cost).
- Cache aggressively per `(document_id, format)` so re-playing or sharing costs **$0**.
