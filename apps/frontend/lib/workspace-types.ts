export const GUEST_CHAT_LIMIT = 3;
export const GUEST_UPLOAD_LIMIT = 1;

export type ViewerState = {
  isAuthenticated: boolean;
  name: string | null;
  email: string | null;
};

export type Citation = {
  label: string;
  page: number | null;
  chunk?: number | null;
  /** Supporting excerpt from the retrieved chunk for quote cards & PDF highlights (F01/F02). */
  snippet?: string | null;
  /** Optional source document ID for future multi-document notebooks (F09). */
  source_document_id?: string | null;
};

export type InsightItem = {
  text: string;
  page?: number | null;
  chunk?: number | null;
};

export type InsightEntry = string | InsightItem;

export type QuizQuestion = {
  question: string;
  answer: string;
  page?: number | null;
  chunk?: number | null;
};

export function normalizeInsightItem(entry: InsightEntry): InsightItem {
  if (typeof entry === "string") {
    return { text: entry, page: null, chunk: null };
  }
  return {
    text: entry.text,
    page: entry.page ?? null,
    chunk: entry.chunk ?? null,
  };
}

export type SourceKind = "pdf" | "docx" | "txt" | "md" | "url";

export const SOURCE_KIND_LABEL: Record<SourceKind, string> = {
  pdf: "PDF",
  docx: "DOCX",
  txt: "TXT",
  md: "Markdown",
  url: "URL",
};

export function normalizeSourceKind(
  value: string | null | undefined
): SourceKind | null {
  if (!value) {
    return null;
  }

  const candidate = value.trim().toLowerCase();
  return candidate in SOURCE_KIND_LABEL ? (candidate as SourceKind) : null;
}

/** Fallback when a snapshot has no backend kind (the frontend DB has no column). */
export function sourceKindFromFileName(fileName: string): SourceKind {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".pdf")) {
    return "pdf";
  }
  if (lower.endsWith(".docx")) {
    return "docx";
  }
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) {
    return "md";
  }
  if (lower.endsWith(".txt")) {
    return "txt";
  }
  return "pdf";
}

export function sourceKindOf(document: {
  fileName: string;
  sourceKind?: SourceKind;
}): SourceKind {
  return document.sourceKind ?? sourceKindFromFileName(document.fileName);
}

export function isPdfDocument(document: {
  fileName: string;
  sourceKind?: SourceKind;
}): boolean {
  return sourceKindOf(document) === "pdf";
}

export type AnswerMode =
  | "balanced"
  | "concise"
  | "deep"
  | "tutor"
  | "quote_only"
  | "eli5";

export const ANSWER_MODES: ReadonlyArray<{
  id: AnswerMode;
  label: string;
  description: string;
}> = [
  { id: "balanced", label: "Balanced", description: "Clear, cited answers" },
  { id: "concise", label: "Concise", description: "Brief bullets or 3–4 lines" },
  { id: "deep", label: "Deep", description: "Detailed structured breakdown" },
  { id: "tutor", label: "Tutor", description: "Guided Socratic hints" },
  { id: "quote_only", label: "Quotes", description: "Verbatim excerpts only" },
  { id: "eli5", label: "ELI5", description: "Simple plain-language analogies" },
];

export function isAnswerMode(value: unknown): value is AnswerMode {
  return (
    typeof value === "string" &&
    ANSWER_MODES.some((mode) => mode.id === value)
  );
}

export type DocumentSummary = {
  documentId: string;
  fileName: string;
  status: "queued" | "indexing" | "ready" | "failed";
  chunksIndexed: number | null;
  chatsUsed: number;
  createdAt: string;
  /** Set from backend responses; derived from the file name as a fallback. */
  sourceKind?: SourceKind;
  mimeType?: string;
  summary?: string | null;
  keyPoints?: InsightEntry[];
  actionItems?: InsightEntry[];
  quiz?: QuizQuestion[];
  /** Document-aware starter questions generated alongside insights (F08). */
  suggestedQuestions?: string[];
  /** Fraction of document characters covered by insights (0..1). */
  insightsCoverage?: number | null;
  /** Indexing failure message from the backend, if any. */
  error?: string | null;
  /** pending while insights generate; ready/unavailable once they finish. */
  insightsStatus?: "pending" | "ready" | "unavailable";
  /** True when queued/indexing has not progressed for too long. */
  stalled?: boolean;
  /** Client-only: optimistic switch waiting for workspace hydration. */
  detailsPending?: boolean;
};

export function hasDocumentInsights(
  document: DocumentSummary | null
): boolean {
  if (!document) {
    return false;
  }

  return (
    Boolean(document.summary) ||
    (document.keyPoints?.length ?? 0) > 0 ||
    (document.actionItems?.length ?? 0) > 0 ||
    (document.quiz?.length ?? 0) > 0
  );
}

export type WorkspaceState = {
  viewer: ViewerState;
  limits: {
    maxChats: number | null;
    remainingChats: number | null;
    chatsUsed: number;
    uploadCount: number;
    uploadAllowed: boolean;
    limitReached: boolean;
  };
  activeDocument: DocumentSummary | null;
  documents: DocumentSummary[];
};

export type UploadDocumentResponse = {
  document: DocumentSummary;
};

export type ChatDocumentResponse = {
  answer: string;
  remainingChats: number | null;
  sources?: string[];
};
