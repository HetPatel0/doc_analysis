# Bookify Feature Roadmap & Product Research

> Durable planning folder created from a full review of `apps/backend` and `apps/frontend` paired with 2025–2026 market & RAG research.
> Interactive visual dashboard: [bookify-feature-roadmap.html](./bookify-feature-roadmap.html) (open directly in any browser).

## Core Thesis

Users on Reddit (r/SaaS, r/LangChain, r/LLMDevs) and Hacker News are tired of thin "chat with PDF" wrappers that choke on tables, lose context past one file, and force readers to re-check claims manually. Bookify already has strong fundamentals (Drafting Vellum UI, Better Auth, Neon + pgvector, SSE streaming, watchdog recovery, Playwright E2E, RAG eval harness).

The highest-ROI path is to:
1. **Finish stability first** — close open items in [../../PLAN.md](../../PLAN.md) (`Phase 4.9` security pass, `Phase 4.10` live Neon + Mistral QA).
2. **Win on passage-level trust** — make every citation hoverable, copyable, searchable, and visibly highlighted on the exact PDF passage.
3. **Fix silent retrieval & insights blind spots** — global SQL hybrid search (`tsvector` + `pgvector 0.8` `iterative_scan`), whole-document map-reduce insights, per-page OCR 4.1, and semantic chunk offsets.
4. **Break the 1-document ceiling** — notebooks, cross-document synthesis, and Anara/Elicit-style folder-to-table matrices.
5. **Stay Mistral-only** — 17 of 18 features require **zero new AI vendors** (Mistral provides chat, embeddings, OCR 4.1, structured JSON, batch API, prompt caching, Voxtral Transcribe 3, and Voxtral Mini TTS 3).

---

## Documents in This Folder

- [README.md](./README.md) — This index, status tracker, waves, and unit economics.
- [code-audit.md](./code-audit.md) — 6 verified bugs/blind spots in the live repo with exact line references.
- [competitive-benchmark.md](./competitive-benchmark.md) — Feature comparison vs. NotebookLM, Anara, SciSpace, Humata, ChatPDF, and Readwise Reader, plus research sources.
- [bookify-feature-roadmap.html](./bookify-feature-roadmap.html) — Self-contained interactive HTML report (filterable explorer, Impact × Effort matrix, pick-list spec exporter).
- [features/](./features/) — Individual implementation specs (`F01`–`F18`) ready to pick up in future sessions.

---

## Feature Tracker (F01–F18)

| ID | Feature | Track | Wave | Effort | Impact | Mistral-Only | Status |
|---|---|---|---|---|---|---|---|
| [F01](./features/F01-pdf-text-layer-search-highlight.md) | PDF Text Layer, Search & Citation Highlighting | Trust | Wave 1 | S | 5/5 | Yes | `done` |
| [F02](./features/F02-citation-hover-quote-cards.md) | Citation Hover Quote Cards + Persistent Metadata | Trust | Wave 1 | S | 5/5 | Yes | `planned` |
| [F03](./features/F03-select-to-ask-bar.md) | Select-to-Ask Floating Action Bar | Trust | Wave 1 | S | 4/5 | Yes | `planned` |
| [F04](./features/F04-mistral-ocr-4-1-layout-latex.md) | Mistral OCR 4.1 Per-Page + Tables, LaTeX & BBoxes | Trust | Wave 2 | M | 5/5 | Yes | `planned` |
| [F05](./features/F05-global-hybrid-search-iterative-scan.md) | True Global Hybrid Search (`tsvector` + `iterative_scan`) | RAG | Wave 1 | S | 5/5 | Yes | `planned` |
| [F06](./features/F06-contextual-retrieval-semantic-offsets.md) | Contextual Retrieval Prefixes + Semantic Offset Fix | RAG | Wave 2 | M | 4/5 | Yes | `planned` |
| [F07](./features/F07-map-reduce-cited-insights.md) | Whole-Document Map-Reduce Insights + Page Chips | RAG | Wave 1 | M | 5/5 | Yes | `planned` |
| [F08](./features/F08-answer-modes-smart-starters.md) | Answer Modes, Doc-Aware Starters & Follow-Up Chips | RAG | Wave 1 | S | 4/5 | Yes | `planned` |
| [F09](./features/F09-notebooks-cross-doc-chat.md) | Notebooks / Folders & Cross-Document Chat | Multi-Doc | Wave 2 | L | 5/5 | Yes | `planned` |
| [F10](./features/F10-folder-to-table-matrix.md) | Structured Comparison Matrix (Folder-to-Table) | Multi-Doc | Wave 3 | M | 5/5 | Yes | `planned` |
| [F11](./features/F11-library-search-threads-cmdk.md) | Library Search, Multi-Thread Chats & `Cmd+K` Palette | Multi-Doc | Wave 2 | M | 4/5 | Yes | `planned` |
| [F12](./features/F12-persistent-highlights-notes.md) | Persistent Highlights, Margin Notes & Bookmarks | Multi-Doc | Wave 3 | M | 4/5 | Yes | `planned` |
| [F13](./features/F13-interactive-flashcards-sm2.md) | Interactive Flashcards (SM-2) + Anki Export | Learning | Wave 3 | M | 4/5 | Yes | `planned` |
| [F14](./features/F14-audio-overviews-voxtral-tts.md) | Audio Overviews & Read-Aloud (Voxtral TTS 3) | Learning | Wave 3 | L | 5/5 | Yes | `planned` |
| [F15](./features/F15-concept-mind-map-timeline.md) | Interactive Concept Mind Map & Timeline | Learning | Wave 3 | M | 4/5 | Yes | `planned` |
| [F16](./features/F16-expanded-formats-audio-youtube.md) | EPUB, PPTX, XLSX/CSV, arXiv, YouTube & Audio | Scale & Input | Wave 3 | M | 4/5 | Yes | `planned` |
| [F17](./features/F17-export-study-packs-share-links.md) | Export Study Packs (MD/PDF/BibTeX) & Share Links | Scale & Input | Wave 3 | S | 3/5 | Yes | `planned` |
| [F18](./features/F18-object-storage-worker-queue.md) | Cloudflare R2 / S3 Storage + Decoupled Index Worker | Scale & Input | Wave 3 | M | 4/5 | Adds R2/S3 | `planned` |

Status convention: `planned` → `in-progress` → `done` (or `deferred`).

---

## Execution Waves

### Wave 0 — Stability & Prerequisite Fixes (~3–5 days)
- Finish `PLAN.md` **Phase 4.9** (security pass: secret rotation, CORS, SSRF edge cases, rate-limit burst tests).
- Finish `PLAN.md` **Phase 4.10** (live manual QA against real Neon + Mistral, including guest→user claim and SSE streaming).
- Fix `start_index` omission in semantic chunking (`chunking.py:188`) — prerequisite for `F06`. ✅
- Add `source_kind` column on Drizzle `document` table and `citations` JSONB on `message` — prerequisite for `F02` and `F18`. ✅ (`0003_roadmap_prerequisites`)

### Wave 1 — Trust & Retrieval Quick Wins (~1.5–2 weeks)
- `F01`, `F02`, `F03`, `F05`, `F08`, `F07`.
- Delivers the largest jump in perceived accuracy and user trust with low schema risk.

### Wave 2 — Core Research Moats & Multi-Doc (~3–4 weeks)
- `F04`, `F06`, `F11`, `F09`.
- Breaks the single-PDF ceiling and hardens parsing/retrieval on dense academic, legal, and scanned PDFs.

### Wave 3 — Differentiators, Active Recall & Phase 5 Growth (~4–6 weeks)
- `F10`, `F12`, `F13`, `F15`, `F16`, `F18`, `F14`, `F17`.
- Note: ship `F18` (R2/S3 storage) before `F14` (Audio Overviews) so generated MP3s have durable, range-capable storage.

---

## Verified Mistral & Infra Unit Economics (2026)

| Capability | Model / Tech | Rate | Example Cost | Feature |
|---|---|---|---|---|
| Layout & Table OCR | `mistral-ocr-4-1` (`mistral-ocr-latest`) | $4.00 / 1k pages ($2.00 batch) | 25-page paper = $0.10 ($0.05 batch) | F04 |
| Annotated OCR (Schema / BBox) | `mistral-ocr-4-1` | $5.00 / 1k pages ($2.50 batch) | 25-page paper = $0.125 ($0.063 batch) | F04, F01 |
| Audio Overview TTS | `Voxtral Mini TTS 3` | $13.00 / 1M chars | 5-min script (~4,500 chars) = $0.06 | F14 |
| Lecture Transcription | `Voxtral Mini Transcribe 3` | $0.0035 / min | 60-min lecture = $0.21 | F16 |
| Global Hybrid Search | `pgvector 0.8` + `tsvector` GIN | $0 extra on Neon | Eliminates missed exact keywords | F05 |
| Dedicated Reranker | No native Mistral endpoint | Keep local RRF / optional LLM score | Avoids adding a 3rd-party vendor | F05, F06 |

---

## What NOT to Build Yet

1. **Second LLM provider right now** — Mistral already covers chat, embeddings, OCR 4.1, structured JSON, batching, prompt caching, Voxtral Transcribe 3, and TTS 3. Adding OpenAI/Anthropic complicates evals unnecessarily.
2. **Video Overviews** — High compute cost and slow UX compared to Audio Overviews (`F14`) + interactive Mind Maps (`F15`).
3. **Separate vector database (Pinecone/Qdrant/Weaviate)** — Neon Postgres + `pgvector 0.8` (`iterative_scan`) + `tsvector` GIN keeps storage transactional and simple.
4. **Native iOS/Android apps** — Prioritize responsive mobile UX, PWA manifest, and offline-cached text/PDF reading first.
5. **Real-time multiplayer editing** — Start with async read-only share links (`F17`) before building CRDT collaboration.

---

## How to Use This Folder in Future Sessions

When starting work on a feature, point an agent straight at the file, e.g.:
- *"Implement `docs/roadmap/features/F01-pdf-text-layer-search-highlight.md` following its acceptance criteria."*
- Update the row status in this `README.md` (`planned` → `in-progress` → `done`) and check off the acceptance criteria inside the feature file when its PR merges.
