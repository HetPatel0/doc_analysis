# F16 — EPUB, PPTX, XLSX/CSV, arXiv, YouTube & Audio Ingestion

| Field | Value |
|---|---|
| **Status** | `planned` |
| **Track** | Formats & Scale |
| **Wave** | Wave 3 (Core Moat) |
| **Effort** | M (1–2 weeks) |
| **Impact** | 4/5 |
| **Mistral-Only** | Yes (`Voxtral Mini Transcribe 3` for audio — $0.0035/min!) |
| **Prerequisites** | Wave 0 `source_kind` column on Drizzle `document` table recommended |
| **Related Audit** | [Audit #6](../code-audit.md#6-reloaded-messages-lose-structured-citation--source_kind-metadata-medium) |

## Problem & Market Validation
There is an ironic gap: an app named **Bookify** cannot open **EPUB** books yet! Beyond PDF/DOCX/TXT/MD/URL, students and knowledge workers constantly feed **lecture slides (PPTX)**, **datasets/financial sheets (XLSX/CSV)**, **arXiv research papers**, **YouTube lectures**, and **recorded class audio / meetings (MP3/WAV/M4A)**. NotebookLM and Readwise Reader win loyalty largely because *whatever* format you're studying drops right in.

## Current Codebase Reality
- `apps/backend/app/services/loaders.py`: supports `pdf`, `docx`, `txt`, `md`, `url` only.
- `apps/backend/app/services/url_import.py`: fetches a single HTML/text page via `trafilatura` (no arXiv PDF detection, no YouTube transcript extraction).
- `apps/frontend/lib/workspace-types.ts`: `SourceKind = "pdf" | "docx" | "txt" | "md" | "url"`.

## Detailed Design

### New File Loaders (`apps/backend/app/services/loaders.py`)
1. **EPUB (`.epub`):**
   - Magic-byte check: ZIP archive containing `META-INF/container.xml` + `mimetype` (`application/epub+zip`).
   - Parse spine order via `ebooklib` or stdlib `zipfile` + XML parser (`defusedxml` or safe stdlib). Emit one `Document` per chapter with `chapter_title` & `chapter_index` metadata (citations become `ch. 3, chunk 2`!).
2. **PPTX (`.pptx`):**
   - Magic-byte check: ZIP archive containing `ppt/slides/`.
   - Extract slide titles, body text, tables, AND **speaker notes** via `python-pptx`, storing `page = slide_index` so citations seamlessly show `slide 12` (or `p. 12`)!
3. **XLSX / CSV (`.xlsx`, `.csv`):**
   - Convert each sheet into clean GFM Markdown tables (with header row repeated per chunk when a large sheet splits!). Store `sheet_name` metadata and cap total cell count to guard memory/token blowup.
4. **Audio (`.mp3`, `.wav`, `.m4a`):**
   - Transcribe via **Mistral `Voxtral Mini Transcribe 3`** (`$0.0035/min` — a 60-minute lecture costs **$0.21**!) with **speaker diarization** and **timestamps**.
   - Emit segments tagged with `start_seconds` so citations show clickable timestamps (`14:22`)!

### Smarter URL Importer (`apps/backend/app/services/url_import.py`)
1. **arXiv links (`arxiv.org/abs/...` or `arxiv.org/pdf/...`):**
   - Detect arXiv ID, preserve SSRF validation, fetch the PDF directly through the existing PDF pipeline (far cleaner than scraping the abstract page!).
2. **YouTube URLs (`youtube.com/watch?v=...`, `youtu.be/...`):**
   - Fetch available captions/transcript (`youtube-transcript-api` or graceful error when disabled), preserving timestamps (`[08:14]`) so citations jump straight to the moment on YouTube!
   - Keep strict allowlist + SSRF checks on all outbound requests.

### Frontend Updates
- Expand `SourceKind`, `SUPPORTED_UPLOAD_ACCEPT`, `SOURCE_KIND_LABEL`, and `format_citation_label` (`ch. 3`, `slide 12`, `14:22`, `Sheet1`).
- Render timestamp citations for YouTube/audio as clickable links (external `t=500s` for YouTube, seek player for uploaded audio).

## Edge Cases & Failure Modes
- **Zip bombs / malicious OOXML (`.epub`, `.pptx`, `.xlsx`):** Enforce decompressed size limits and member count limits before reading ZIP entries!
- **Audio length cap:** Enforce `MAX_AUDIO_MINUTES` (e.g. 60 min) and size cap (`BOOKIFY_MAX_UPLOAD_MB` or separate audio limit).
- **Huge spreadsheets (100k rows):** Sample/cap cleanly with a warning banner (`"Indexed first 2,000 rows per sheet"`).
- **YouTube transcripts disabled / blocked:** Return a clear user-facing error suggesting manual transcript upload instead of failing silently.

## Files to Touch
- `apps/backend/requirements.txt` (`python-pptx`, `openpyxl`, optional `ebooklib` / `youtube-transcript-api`)
- `apps/backend/app/config.py`
- `apps/backend/app/services/loaders.py`
- `apps/backend/app/services/url_import.py`
- `apps/backend/app/services/formatting.py`
- `apps/frontend/lib/upload.ts`
- `apps/frontend/lib/workspace-types.ts`
- `apps/frontend/components/text-viewer.tsx` (chapter/slide/timestamp badges)

## Acceptance Criteria
- [ ] EPUB, PPTX (incl. speaker notes), CSV, and XLSX upload, validate magic bytes, index, and cite with meaningful coordinates (`ch.`, `slide`, `sheet`).
- [ ] Uploaded lecture audio transcribes via `Voxtral Mini Transcribe 3` and renders timestamp citations.
- [ ] Pasting an `arxiv.org/abs/<id>` URL imports the full PDF paper through the PDF pipeline.
- [ ] Zip-bomb/oversized fixture tests reject safely with `400`/`413`.
- [ ] Offline `pytest` covers every new loader using tiny generated fixtures.

## Cost & Risk Notes
- EPUB / PPTX / XLSX / CSV / arXiv: **$0 extra API cost** beyond standard embeddings.
- Audio transcription: **$0.0035 / min** (`$0.21/hr`) — consider signed-in / Pro gating in `PLAN.md` Phase 5.1.
