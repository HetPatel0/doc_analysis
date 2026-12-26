# RAG quality: golden-set eval

The unit tests in `tests/` are offline and deterministic. Retrieval quality is
measured separately by `scripts/rag_eval.py`, which runs the real pipeline
(Mistral embeddings, pgvector, the configured chat model) against a fixed
document with known answers.

## Run it

From `apps/backend`, with `MISTRAL_API_KEY` and `DATABASE_URL` set:

```bash
# Retrieval only: no LLM answers, cheapest, fastest
.venv/bin/python scripts/rag_eval.py

# Full: retrieve + answer + citations + refusal check
.venv/bin/python scripts/rag_eval.py --mode full --json /tmp/rag-eval.json

# Regress-proof a change with stricter thresholds
.venv/bin/python scripts/rag_eval.py --mode full \
  --min-hit-rate 0.9 --min-keyword-recall 0.8 --max-unexpected-refusals 0
```

Exit codes: `0` thresholds met, `1` regression, `2` setup/API problem. Only the
golden PDF is indexed, into the pgvector store as document `rag-eval`; those
rows are deleted before and after the run, so your real documents are never
touched. `BOOKIFY_STORE=memory` runs the same eval without a database (it does
not exercise the SQL path).

Flags worth knowing:

| Flag | Meaning |
|---|---|
| `--mode retrieval\|full` | `full` costs ~9 LLM calls; `retrieval` is embeddings only |
| `--top-k N` | Override `RAG_RETRIEVAL_TOP_K` for the run |
| `--min-hit-rate` | Share of questions whose expected page must be cited |
| `--min-keyword-recall` | Share of expected keywords that must appear |
| `--max-unexpected-refusals` | Answerable questions the model may refuse (default 0) |
| `--temperature` | Eval temperature, default 0 for stable runs |
| `--json PATH` | Write per-question detail |

## Golden set

- `tests/fixtures/nimbus-notes.pdf` — 10-page synthetic product handbook.
  Regenerate with `.venv/bin/python scripts/make_golden_pdf.py`.
- `tests/fixtures/golden_qa.json` — 11 questions: 10 answerable (2 of them
  multi-turn with `history`) and 1 intentionally unanswerable to check refusals.

Each question is scored on:

1. **hit** — is the expected page among the retrieved citations?
2. **context keyword recall** — are the expected facts in the retrieved text?
3. **answer keyword recall** (`full`) — are the facts in the answer?
4. **refusal behaviour** (`full`) — unanswerable questions must produce the
   exact refusal sentence, answerable ones must not.

Keyword matching lowercases and collapses whitespace on both sides before
comparing. PDF text keeps hard line breaks (`"shared\nworkspaces"`), so the old
raw-substring matcher scored a correctly retrieved phrase as a miss.

Multi-turn entries carry a `history` list and go through the same
`ChatRequest` the app receives, so query rewriting is exercised for real. The
harness reports `rewrites_used` and a per-question `rewrite` column: `yes` means
the model rewrote the query, `no` means the deterministic query was used.

## Baseline (before Phase 3.3, 2026-10-31, `open-mistral-nemo`)

`--mode retrieval`: hit rate **1.00**, context recall **0.963** (10 chunks,
top-k 5).

`--mode full`: hit rate **1.00**, context recall **0.963**, answer recall
**0.875**, refusals **1/1**, one unexpected refusal.

One real failure the harness caught:

- `refunds` — *"How many days do I have to request a refund?"* → the model
  answered *"I could not find the answer in the document."* even though the
  correct chunk (`p. 3`: "Refunds are issued within 14 days of purchase") was
  the first context block and the page-3 citation was correct.
- The same context answered *"What is the refund window?"* correctly, so this
  was a generation-time paraphrase/refusal limitation of `open-mistral-nemo`,
  not retrieval.

## After Phase 3.3 (2026-10-31, `open-mistral-nemo`)

| Metric | Before | After |
|---|---:|---:|
| Retrieval hit rate | 1.000 | 1.000 |
| Context keyword recall | 0.963 | 0.963 |
| Answer keyword recall | 0.875 | **1.000** |
| Unexpected refusals (answerable) | 1 (`refunds`) | **0** |
| Expected refusals (unanswerable) | 1/1 | 1/1 |

Both modes exit `0` with the default thresholds. Reproduce with:

```bash
.venv/bin/python scripts/rag_eval.py --mode retrieval
.venv/bin/python scripts/rag_eval.py --mode full --json /tmp/rag-eval.json
```

### What changed

- **Generation-time refusal fix (the actual refunds fix).** The system prompt
  now says a fact may be paraphrased and asks the model to *silently identify
  the supporting sentence before answering*; it refuses only when no sentence
  supports an answer. This is deliberately a prompt change, not a retrieval
  change: the correct chunk was already first in the context. The earlier
  "context may phrase things differently" sentence alone did **not** fix it.
- **Query rewriting** (`app/services/query_rewrite.py`). Recent user turns plus
  the current question are rewritten into one standalone retrieval query with
  the chat model. The call is best-effort: errors, timeouts
  (`RAG_QUERY_REWRITE_TIMEOUT`, default 6 s) and empty output fall back to
  today's deterministic concatenation. `RAG_QUERY_REWRITE=false` disables it.
  The extra call is skipped when there is no useful history (no prior user turn
  with at least two content terms) **and** the question is concrete: at least
  two content terms, no follow-up prefix (`and`, `what about`, ...), and no
  pronoun in the first four tokens. That keeps single-turn eval and most
  production questions on the cheap path.
- **Hybrid retrieval** (`app/services/retrieval.py`). A pure similarity search
  fetches `max(2 × RAG_RETRIEVAL_FETCH_K, 20)` candidates. Duplicate chunks are
  removed by `document_id/page/chunk`, then BM25 scores the candidate pool.
  Dense and lexical rankings are fused with reciprocal rank fusion (RRF,
  `RAG_RETRIEVAL_RRF_K`, default 60) and the fused pool is reranked with
  normalised BM25, fused score, query-term coverage, phrase/proximity evidence
  and a small dense-rank prior before the final top-k. MMR was replaced because
  RRF needs a meaningful dense rank, and the lexical signal already supplies
  the diversity MMR was approximating.
- `RAG_RETRIEVAL_TOP_K`, `RAG_RETRIEVAL_FETCH_K`, source labels, citations and
  SSE event shapes are unchanged.

### Store (Phase 3.1)

Chunks and document status now live in Postgres instead of per-document Chroma
directories: `document_index` (status, chunk count, insights) and
`document_chunk` (`vector(1024)` embedding + HNSW cosine index), created lazily
by `app/services/store.py`. Retrieval is unchanged above the store — cosine
candidate pool, then BM25/RRF fusion and the multi-signal rerank.

The numbers below were reproduced on both the in-memory store and
`PostgresStore`; `--mode retrieval` and `--mode full` both exit `0` against
pgvector. Documents uploaded before 3.1 are re-indexed with
`scripts/reindex_documents.py`.

### Known measurement artifact (fixed 2026-11-01)

`team-plan` used to show context recall **0.667** even though the page-2 chunk
was retrieved and cited and the answer recall was **1.0**. The PDF line-wraps
"shared\nworkspaces", so the old raw-substring keyword matcher did not see the
phrase. The scorer now collapses whitespace before matching; the golden set was
left untouched.

## Harness fixes (2026-11-01, `open-mistral-nemo`)

| Metric | After 3.3 | After harness fix |
|---|---:|---:|
| Retrieval hit rate | 1.000 | 1.000 |
| Context keyword recall | 0.963 | **1.000** |
| Answer keyword recall | 1.000 | 1.000 |
| Unexpected refusals | 0 | 0 |
| Expected refusals | 1/1 | 1/1 |
| Questions / multi-turn | 9 / 0 | 11 / 2 |
| Rewrites actually used | 0 | 2 |

Changes:

- `keyword_recall` normalises whitespace and case on both the text and the
  expected keyword (`scripts/rag_eval.py`). This fixes the `team-plan` artifact
  above without editing the golden set.
- Golden-set entries may include `history`. The harness builds the same
  `ChatRequest` the API receives and formats that history into the answer
  prompt, so the query-rewrite path is covered end to end (2 new multi-turn
  cases: `team-plan-followup`, `api-limit-followup`).
- `chat_service.retrieve_with_query` returns the query that was searched;
  `retrieve` keeps its old signature. The harness records `rewrite_used` per
  question and `rewrites_used` in the summary, so a silent fallback to the
  deterministic query is visible instead of invisible.
- `tests/test_rag_eval.py` pins the normalisation, the request/history plumbing
  and the "multi-turn triggers rewrite, concrete single-turn does not" heuristic.

## Chunking (Phase 3.4, 2026-11-03)

`RAG_CHUNK_STRATEGY` selects the splitter:

- `recursive` (default) — the original size-based splitter: 900-token target,
  120-token overlap, cutting at paragraph/sentence/word boundaries.
- `semantic` — split each page into sentences, embed them with the same
  `mistral-embed` model, and break where the cosine distance between adjacent
  sentences is above the page's `RAG_CHUNK_SEMANTIC_PERCENTILE` (default 95)
  **and** at least `RAG_CHUNK_SEMANTIC_MIN_DISTANCE` (default 0.10). Groups are
  capped at `RAG_CHUNK_SIZE`, short fragments are merged with the neighbour
  across the weaker boundary instead of being dropped, and pages are never
  merged. Any embedding error falls back to `recursive` for that document.

Both strategies return the same metadata (`page_number`, `chunk_index`,
`source_label`), so retrieval, citations and the frontend are unchanged.
Switching strategies invalidates the stored vectors because they belong to the
old chunk boundaries; reindex afterwards:

```bash
RAG_CHUNK_STRATEGY=semantic .venv/bin/python scripts/reindex_documents.py
```

The eval reports `chunk_strategy`, `chunk_size` and `chunk_overlap` in its
summary so two runs can be compared without guessing the configuration.

### Measured on the golden PDF

| Metric | recursive (default) | semantic |
|---|---:|---:|
| Chunks | 10 | 13 |
| Retrieval hit rate | 1.000 | 1.000 |
| Context keyword recall | 1.000 | 1.000 |
| Answer keyword recall | 1.000 | 1.000 |
| Unexpected refusals | 0 | 0 |
| Index seconds (retrieval mode) | 22.5 | 25.3 |

Both strategies pass `--mode retrieval` and `--mode full` with zero unexpected
refusals. The golden set is saturated, so this proves **no regression**, not a
quality win: semantic chunking produced three more chunks and slightly slower
indexing for identical retrieval scores. The default therefore stays
`recursive`; `semantic` is available for experiments and a harder corpus.

## Global hybrid search (F05, 2026-12-26)

Retrieval now fuses dense vector similarity and full-text lexical search **globally inside Postgres** instead of running BM25 only inside the dense top-32:

- **Schema (`app/services/store.py`):** `document_chunk` gains an idempotent stored generated `search_vector` (`tsvector` using `RAG_FTS_CONFIG`, default `'english'`, allow-listed) and a GIN index (`document_chunk_fts_idx`). Existing chunks are backfilled in place with zero data loss.
- **Filtered HNSW reliability:** `_ensure_pg_schema()` detects `pgvector` version via `pg_extension.extversion`. On `pgvector >= 0.8.0` (Neon runs `0.8.0` on Postgres `17.12`), both `similarity_search()` and `hybrid_search()` run `SET LOCAL hnsw.iterative_scan = 'relaxed_order'` inside the transaction so `WHERE document_id = %s` does not silently under-return rows as the global HNSW index grows. Older versions skip `SET LOCAL` with a warning.
- **Single-round-trip SQL CTE (`PostgresStore.hybrid_search`):**
  1. Dense stream: top `max(2 * k, 20)` chunks by `embedding <=> %(vec)s`.
  2. Strict lexical stream: top `max(2 * k, 20)` chunks matching `websearch_to_tsquery` ranked by `ts_rank_cd`.
  3. Fallback lexical stream: runs in the same round-trip only when strict returns zero rows (long natural-language questions, hyphenated codes like `ERR-4029`, or punctuation like `Section 14.2(b)`), using sanitized OR-joined `to_tsquery` tokens from `retrieval.fts_fallback_query()`.
  4. RRF fusion (`FULL OUTER JOIN`, `RAG_RETRIEVAL_RRF_K`, default `60`). Selection reserves `max(k // 4, 1)` top lexical slots so an exact identifier (`dense_rank=None`) cannot be crowded out of the candidate pool by noisy chunks sharing a common word and high dense similarity; returned order stays strictly RRF descending.
- **Python rerank (`app/services/retrieval.py`):** `rerank_documents()` still runs on top of the fused pool so `PostgresStore` and `MemoryStore` share identical final ranking semantics, now respecting explicit `dense_rank` metadata (including `None` for pure-lexical hits).
- **Offline parity & rollback:** `MemoryStore.hybrid_search()` mirrors the dual-stream BM25+cosine RRF fusion over *all* document chunks (with the same reserved lexical slots). Set `RAG_HYBRID_SQL_ENABLED=false` to fall back to dense-only `similarity_search()`.
- **Golden set:** `nimbus-notes.pdf` p. 9 and `tests/fixtures/golden_qa.json` now include an `error-code` entry (`ERR-4029` / `Section 14.2(b)`).

## What to measure next

- Add questions against a real-world PDF (scanned one too) before trusting the
  scores: the synthetic doc is intentionally clean.
- The two multi-turn cases prove the rewrite call runs and is scored, not that
  it beats the fallback: the synthetic document is lexically unambiguous, so
  the raw question often retrieves the right page anyway. A harder corpus is
  needed to measure rewrite *lift*.
- Keep the golden set small enough to run in under a minute; grow it with cases
  that have actually failed in production.
