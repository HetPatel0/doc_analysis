from __future__ import annotations

import os
from pathlib import Path

from dotenv import load_dotenv

load_dotenv()


def _csv(name: str, default: str) -> list[str]:
    return [
        origin.strip()
        for origin in os.getenv(name, default).split(",")
        if origin.strip()
    ]


def _flag(name: str, default: str) -> bool:
    return os.getenv(name, default).lower() in {"1", "true", "yes"}


class Settings:
    """Central place for every environment-driven setting."""

    base_dir: Path = Path(__file__).resolve().parent.parent
    environment: str = os.getenv("BOOKIFY_ENV", "development").lower()
    storage_backend: str = os.getenv("BOOKIFY_STORAGE_BACKEND", "local").lower()
    storage_dir: Path = Path(os.getenv("BOOKIFY_STORAGE_DIR", str(base_dir)))
    uploads_dir: Path = Path(
        os.getenv("BOOKIFY_UPLOADS_DIR", str(storage_dir / "uploads"))
    )
    vectorstores_dir: Path = Path(
        os.getenv("BOOKIFY_VECTORSTORES_DIR", str(storage_dir / "vectorstores"))
    )

    # S3-compatible object storage (Supabase Storage, Cloudflare R2, AWS S3).
    # Used when BOOKIFY_STORAGE_BACKEND=s3; switching providers is env-only.
    s3_endpoint_url: str = os.getenv("S3_ENDPOINT_URL", "")
    s3_region: str = os.getenv("S3_REGION", "auto")
    s3_bucket: str = os.getenv("S3_BUCKET", "")
    s3_access_key_id: str = os.getenv("S3_ACCESS_KEY_ID", "")
    s3_secret_access_key: str = os.getenv("S3_SECRET_ACCESS_KEY", "")
    s3_prefix: str = os.getenv("S3_PREFIX", "").strip("/")
    s3_force_path_style: bool = _flag("S3_FORCE_PATH_STYLE", "true")

    # Chunking. ``recursive`` is the historical size-based splitter and stays
    # the default; ``semantic`` groups sentences at topic boundaries.
    chunk_strategy: str = os.getenv("RAG_CHUNK_STRATEGY", "recursive").lower()
    chunk_size: int = int(os.getenv("RAG_CHUNK_SIZE", "900"))
    chunk_overlap: int = int(os.getenv("RAG_CHUNK_OVERLAP", "120"))
    min_chunk_chars: int = int(os.getenv("RAG_CHUNK_MIN_CHARS", "80"))
    # Break where the distance between adjacent sentence embeddings is above
    # this percentile of the page, but never below the absolute floor.
    chunk_semantic_percentile: float = float(
        os.getenv("RAG_CHUNK_SEMANTIC_PERCENTILE", "95")
    )
    chunk_semantic_min_distance: float = float(
        os.getenv("RAG_CHUNK_SEMANTIC_MIN_DISTANCE", "0.10")
    )
    retrieval_fetch_k: int = int(os.getenv("RAG_RETRIEVAL_FETCH_K", "16"))
    retrieval_top_k: int = int(os.getenv("RAG_RETRIEVAL_TOP_K", "5"))
    # Hybrid retrieval: fuse dense candidates with BM25, then rerank. RRF's
    # rank constant; 60 is the value from the original RRF paper.
    retrieval_rrf_k: int = int(os.getenv("RAG_RETRIEVAL_RRF_K", "60"))
    # Global SQL hybrid search: Postgres tsvector/GIN + pgvector iterative_scan.
    # ``fts_config`` is validated against an allow-list before SQL use.
    fts_config: str = os.getenv("RAG_FTS_CONFIG", "english").lower()
    hybrid_sql_enabled: bool = _flag("RAG_HYBRID_SQL_ENABLED", "true")

    # Vector storage. Postgres + pgvector (Neon) is the production store;
    # "memory" keeps everything in-process for tests and DB-less local runs.
    database_url: str = os.getenv("DATABASE_URL", "")
    store_backend: str = os.getenv("BOOKIFY_STORE", "postgres").lower()
    # mistral-embed returns 1024 floats; changing the model needs a reindex.
    embedding_dim: int = int(os.getenv("RAG_EMBEDDING_DIM", "1024"))
    embedding_batch_size: int = int(os.getenv("RAG_EMBEDDING_BATCH_SIZE", "64"))
    # Fast exponential backoff for transient 5xx/429/timeout embedding errors.
    # Permanent errors (e.g. 400/401/402) are never retried.
    embedding_max_retries: int = int(os.getenv("RAG_EMBEDDING_MAX_RETRIES", "2"))
    embedding_retry_base_seconds: float = float(
        os.getenv("RAG_EMBEDDING_RETRY_BASE_SECONDS", "1.0")
    )
    chat_embedding_max_retries: int = int(
        os.getenv("RAG_CHAT_EMBEDDING_MAX_RETRIES", "1")
    )
    chat_fts_fallback_enabled: bool = _flag("RAG_CHAT_FTS_FALLBACK", "true")

    # Query rewriting for multi-turn retrieval. Off -> always use the
    # deterministic concatenation of recent user turns + current question.
    query_rewrite: bool = _flag("RAG_QUERY_REWRITE", "true")
    query_rewrite_timeout_seconds: float = float(
        os.getenv("RAG_QUERY_REWRITE_TIMEOUT", "6")
    )

    # Post-answer follow-up question chips (F08). Disableable for latency.
    followups_enabled: bool = _flag("RAG_FOLLOWUPS_ENABLED", "true")

    # OCR fallback for scanned PDFs (no text layer).
    # auto  -> try local tesseract, then Mistral OCR, then fail with a clear error
    # off   -> never OCR (scans fail as before)
    ocr_provider: str = os.getenv("OCR_PROVIDER", "auto").lower()
    ocr_min_chars_per_page: int = int(os.getenv("OCR_MIN_CHARS_PER_PAGE", "100"))
    ocr_max_pages: int = int(os.getenv("OCR_MAX_PAGES", "40"))
    ocr_model: str = os.getenv("OCR_MODEL", "mistral-ocr-latest")
    ocr_lang: str = os.getenv("OCR_LANG", "eng")
    ocr_dpi: int = int(os.getenv("OCR_DPI", "200"))
    ocr_timeout_seconds: int = int(os.getenv("OCR_TIMEOUT_SECONDS", "120"))

    mistral_api_key: str = os.getenv("MISTRAL_API_KEY", "")

    mistral_model: str = os.getenv("MISTRAL_MODEL", "open-mistral-nemo")
    cors_origins: list[str] = _csv(
        "CORS_ORIGINS", "http://localhost:3000,http://127.0.0.1:3000"
    )
    warm_on_startup: bool = _flag("BOOKIFY_WARM_ON_STARTUP", "true")

    api_secret: str = os.getenv("BOOKIFY_API_SECRET", "")
    max_upload_mb: int = int(os.getenv("BOOKIFY_MAX_UPLOAD_MB", "20"))
    # A document stuck in queued/indexing for longer than this is treated as
    # orphaned (the in-process indexing task died on a deploy/restart).
    index_stale_seconds: int = int(
        os.getenv("BOOKIFY_INDEX_STALE_SECONDS", "900")
    )
    # Self-healing indexing watchdog: automatically re-queues stalled documents.
    index_auto_retry: bool = _flag("BOOKIFY_INDEX_AUTO_RETRY", "true")
    index_max_attempts: int = int(os.getenv("BOOKIFY_INDEX_MAX_ATTEMPTS", "3"))
    index_watchdog_interval_seconds: float = float(
        os.getenv("BOOKIFY_INDEX_WATCHDOG_INTERVAL_SECONDS", "60")
    )

    # URL import: a single page, no crawling. The fetch path validates DNS and
    # every redirect against the SSRF guard in ``services/url_import.py``.
    url_import_enabled: bool = _flag("BOOKIFY_URL_IMPORT", "true")
    url_import_timeout_seconds: float = float(
        os.getenv("BOOKIFY_URL_IMPORT_TIMEOUT", "10")
    )
    url_import_max_redirects: int = int(
        os.getenv("BOOKIFY_URL_IMPORT_MAX_REDIRECTS", "3")
    )
    url_import_max_mb: int = int(os.getenv("BOOKIFY_URL_IMPORT_MAX_MB", "5"))

    sentry_dsn: str = os.getenv("SENTRY_DSN", "")
    sentry_environment: str = os.getenv("SENTRY_ENVIRONMENT", "production")
    sentry_traces_sample_rate: float = float(
        os.getenv("SENTRY_TRACES_SAMPLE_RATE", "0.1")
    )
    log_level: str = os.getenv("BOOKIFY_LOG_LEVEL", "INFO").upper()
    log_format: str = os.getenv("BOOKIFY_LOG_FORMAT", "json").lower()

    @property
    def is_production(self) -> bool:
        return self.environment in {"prod", "production"}

    @property
    def max_upload_bytes(self) -> int:
        return self.max_upload_mb * 1024 * 1024

    def validate_production_config(self) -> None:
        """Fail fast on unsafe or incomplete production configuration."""
        if self.storage_backend not in {"local", "s3"}:
            raise RuntimeError(
                f"Invalid BOOKIFY_STORAGE_BACKEND={self.storage_backend!r}. "
                "Expected 'local' or 's3'."
            )
        if self.storage_backend == "s3":
            missing = [
                name
                for name, value in (
                    ("S3_BUCKET", self.s3_bucket),
                    ("S3_ACCESS_KEY_ID", self.s3_access_key_id),
                    ("S3_SECRET_ACCESS_KEY", self.s3_secret_access_key),
                )
                if not value
            ]
            if missing:
                raise RuntimeError(
                    "BOOKIFY_STORAGE_BACKEND=s3 is missing required env vars: "
                    + ", ".join(missing)
                )
        if self.is_production and not self.api_secret:
            raise RuntimeError(
                "BOOKIFY_API_SECRET must be set when BOOKIFY_ENV=production."
            )

    def ensure_storage_dirs(self) -> None:
        if self.storage_backend == "local":
            self.uploads_dir.mkdir(parents=True, exist_ok=True)
            self.vectorstores_dir.mkdir(parents=True, exist_ok=True)


settings = Settings()
