# F05 — True Global Hybrid Search (`tsvector` + `pgvector 0.8` `iterative_scan`)

| Field | Value |
|---|---|
| **Status** | `done` |
| **Track** | RAG & AI Quality |
| **Wave** | Wave 1 (Quick Win) |
| **Effort** | S (1–3 days) |
| **Impact** | 5/5 |
| **Mistral-Only** | Yes ($0 extra infra on Neon Postgres) |
| **Prerequisites** | Verify Neon Postgres has `pgvector >= 0.8.0` (`SELECT extversion FROM pg_extension WHERE extname='vector';`) |
| **Related Audit** | [Audit #3](../code-audit.md#3-bm25-is-trapped-inside-top-32-dense-candidates--hnsw-lacks-iterative_scan-high) |

## Problem & Market Validation
Dense vector embeddings excel at paraphrasing but notoriously miss **exact identifiers** — invoice numbers, legal clause codes (`Section 14.2(b)`), API error codes, gene names, or rare acronyms. Simultaneously, `pgvector` HNSW indexes apply `WHERE document_id = %s` *after* graph traversal: once a database accumulates hundreds of documents, queries asking for `LIMIT 32` on a small 10-chunk PDF can quietly return only a handful of rows. Production RAG guides in 2025–2026 converge on Postgres-native dual retrieval (vector + `tsvector` GIN) merged with Reciprocal Rank Fusion (RRF) plus `pgvector 0.8` iterative scans.

## Current Codebase Reality
- `apps/backend/app/services/store.py:226` creates a global `hnsw (embedding vector_cosine_ops)` index on `document_chunk`.
- `apps/backend/app/services/store.py:585` runs `ORDER BY embedding <=> %s LIMIT %s` filtered by `WHERE document_id = %s` without `hnsw.iterative_scan`.
- `apps/backend/app/services/retrieval.py` implements BM25 in Python *only over the dense candidate list* returned by `similarity_search()` (`max(2 * 16, 20) = 32` chunks). Any exact keyword outside dense top-32 is permanently invisible.

## Detailed Design

### Database Schema (`store.py:_ensure_pg_schema`)
1. Add a stored generated `tsvector` column and GIN index idempotently:
   ```sql
   alter table document_chunk
     add column if not exists search_vector tsvector
     generated always as (to_tsvector('english', coalesce(content, ''))) stored;

   create index if not exists document_chunk_fts_idx
     on document_chunk using gin (search_vector);
   ```
   *(If Postgres/Neon version requires a trigger instead of generated column with `'english'` regconfig, check Neon version and handle gracefully — `'english'` is immutable in modern Postgres.)*
2. Add optional `document_id` + `chunk_index` composite index (note `unique (document_id, chunk_index)` already exists).

### Retrieval Path (`store.py` & `retrieval.py`)
1. Inside `PostgresStore.similarity_search()` (or new `hybrid_search()` method on `Store` Protocol):
   - Set transaction-local `SET LOCAL hnsw.iterative_scan = 'relaxed_order'` (guarded/feature-detected once at startup if `pgvector < 0.8` so older dev Postgres instances never crash!).
   - Execute a single round-trip SQL CTE combining:
     - **Dense stream:** top `fetch_k * 2` chunks ordered by `embedding <=> %s`.
     - **Lexical stream:** top `fetch_k * 2` chunks matching `websearch_to_tsquery('english', %s)` (falling back to OR-joined tokens when AND returns 0 rows) ordered by `ts_rank_cd(search_vector, query)`.
     - **RRF fusion:** `COALESCE(1.0 / (rrf_k + dense_rank), 0) + COALESCE(1.0 / (rrf_k + fts_rank), 0)` (with `rrf_k = settings.retrieval_rrf_k`, default `60`).
2. Keep the existing Python `rerank_documents()` pass (coverage, phrase/bigram proximity, normalized BM25, dense-rank prior) on the fused candidate pool so offline `MemoryStore` and `PostgresStore` share identical ranking semantics.
3. Implement matching lexical+dense fusion inside `MemoryStore` so offline tests exercise the full dual-stream behavior.

### Evaluation
- Add a harder exact-identifier test case to `tests/fixtures/golden_qa.json` (or realworld corpus) where a rare token/code lives inside a noisy section so `scripts/rag_eval.py` actually measures recall lift instead of staying saturated at `1.000`.

## Edge Cases & Failure Modes
- **Exact quoted punctuation / hyphenated IDs (`ERR-4029`):** Ensure fallback `plainto_tsquery` / token-level matching handles symbols `websearch_to_tsquery` might treat as negation (`-`).
- **pgvector < 0.8 in local Docker:** Detect version once via `SELECT extversion FROM pg_extension WHERE extname='vector'` and skip `SET LOCAL hnsw.iterative_scan` with a warning log if `< 0.8.0`.
- **Non-English documents:** `'english'` stemming still matches exact words, though stopwords differ; document `RAG_FTS_CONFIG` env knob (default `'english'`, option `'simple'`) for multilingual collections later.
- **Zero FTS matches (paraphrase query):** Pure dense stream still populates the candidate pool seamlessly.

## Files to Touch
- `apps/backend/app/config.py` (`fts_config`, `hybrid_sql_enabled`)
- `apps/backend/app/services/store.py`
- `apps/backend/app/services/chat.py`
- `apps/backend/app/services/retrieval.py`
- `apps/backend/tests/test_store.py`
- `apps/backend/tests/test_retrieval.py`
- `apps/backend/scripts/rag_eval.py` + `apps/backend/RAG.md`

## Acceptance Criteria
- [x] `document_chunk` gains `search_vector` + GIN index cleanly on an existing DB without wiping data.
- [x] Filtered search sets `hnsw.iterative_scan = 'relaxed_order'` on pgvector ≥ 0.8 (verified via unit test + staging check).
- [x] Exact code/number test case is retrieved even when dense vector ranking places it outside top-32.
- [ ] `scripts/rag_eval.py --mode retrieval` and `--mode full` meet or exceed baseline metrics with zero latency regression (single DB round-trip). *(Verified against live Neon Postgres via synthetic 71-chunk test; live Mistral eval pending recovery from upstream `502 Bad Gateway` on `/v1/embeddings`.)*
- [x] `bash scripts/test.sh` and `ruff check .` pass offline.

## Cost & Risk Notes
- **$0 extra API or SaaS cost** — uses Postgres features already paid for on Neon.
- GIN index adds modest storage/write overhead on `document_chunk` inserts; negligible for Bookify's per-document chunk counts.
