import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  UpstreamError,
} from "@/lib/server/errors";
import {
  getCurrentRequestId,
  REQUEST_ID_HEADER,
} from "@/lib/server/request-context";
import type { AnswerMode } from "@/lib/workspace-types";

const DEFAULT_BACKEND_API_URL =
  process.env.BACKEND_API_URL ??
  process.env.NEXT_PUBLIC_API_URL ??
  "http://127.0.0.1:8000";

const DEFAULT_BACKEND_API_SECRET = process.env.BACKEND_API_SECRET ?? "";

export type BackendStatusResponse = {
  document_id: string;
  file_name: string;
  status: "queued" | "indexing" | "ready" | "failed";
  source_kind?: string;
  mime_type?: string;
  chunks_indexed?: number | null;
  error?: string | null;
  summary?: string | null;
  key_points?: Array<
    string | { text: string; page?: number | null; chunk?: number | null }
  >;
  action_items?: Array<
    string | { text: string; page?: number | null; chunk?: number | null }
  >;
  quiz?: Array<{
    question: string;
    answer: string;
    page?: number | null;
    chunk?: number | null;
  }>;
  suggested_questions?: string[];
  insights_coverage?: number | null;
  insights_status?: "pending" | "ready" | "unavailable";
  stalled?: boolean;
  detail?: string;
};

export type BackendUploadResponse = {
  document_id: string;
  file_name: string;
  status: "queued";
  source_kind?: string;
  mime_type?: string;
  source_url?: string;
  detail?: string;
};

export type BackendChunk = {
  chunk_index: number;
  page_number: number | null;
  start_index: number | null;
  source_label: string;
};

export type BackendFileResponse = {
  body: ReadableStream<Uint8Array>;
  status: number;
  headers: Headers;
};

export type ChatHistoryTurn = {
  role: "user" | "assistant";
  content: string;
};

export type BackendClientConfig = {
  baseUrl?: string;
  secret?: string;
  fetchImpl?: typeof fetch;
};

export interface BackendClient {
  uploadFile(file: File): Promise<BackendUploadResponse>;
  importUrl(url: string): Promise<BackendUploadResponse>;
  getDocumentStatus(documentId: string): Promise<BackendStatusResponse>;
  getDocumentChunks(documentId: string): Promise<BackendChunk[]>;
  retryDocument(documentId: string): Promise<void>;
  regenerateDocumentInsights(
    documentId: string
  ): Promise<BackendStatusResponse>;
  deleteDocument(documentId: string): Promise<void>;
  fetchDocumentFile(
    documentId: string,
    range?: string | null,
    ifRange?: string | null,
    view?: string | null
  ): Promise<BackendFileResponse>;
  openChatStream(
    documentId: string,
    message: string,
    history: ChatHistoryTurn[],
    mode?: AnswerMode
  ): Promise<ReadableStream<Uint8Array>>;
}

function toBackendError(
  status: number,
  detail: string | undefined,
  fallback: string
): Error {
  const message = detail ?? fallback;
  if (status === 400 || status === 422) {
    return new BadRequestError(message);
  }
  if (status === 404) {
    return new NotFoundError(message);
  }
  if (status === 409) {
    return new ConflictError(message);
  }
  if (status === 402 || status === 429 || status === 503) {
    return new UpstreamError(message, 503);
  }
  return new UpstreamError(message, status >= 500 ? 502 : status);
}

export function createBackendClient(
  config: BackendClientConfig = {}
): BackendClient {
  const baseUrl = config.baseUrl ?? DEFAULT_BACKEND_API_URL;
  const secret = config.secret ?? DEFAULT_BACKEND_API_SECRET;
  const fetchFn = config.fetchImpl ?? fetch;

  async function rawFetch(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers ?? {});
    if (secret && !headers.has("X-Bookify-Secret")) {
      headers.set("X-Bookify-Secret", secret);
    }
    const requestId = headers.get(REQUEST_ID_HEADER) ?? getCurrentRequestId();
    if (requestId && !headers.has(REQUEST_ID_HEADER)) {
      headers.set(REQUEST_ID_HEADER, requestId);
    }

    try {
      return await fetchFn(`${baseUrl}${path}`, { ...init, headers });
    } catch {
      throw new UpstreamError(
        "Could not reach the document service. Please try again in a moment.",
        503
      );
    }
  }

  async function requestJson<T>(
    path: string,
    init: RequestInit,
    fallbackError: string
  ): Promise<T> {
    const response = await rawFetch(path, init);
    const result = (await response.json().catch(() => null)) as
      | (T & { detail?: string })
      | null;

    if (!response.ok || !result) {
      throw toBackendError(response.status, result?.detail, fallbackError);
    }

    return result;
  }

  return {
    async uploadFile(file: File): Promise<BackendUploadResponse> {
      const formData = new FormData();
      formData.append("file", file);
      const result = await requestJson<BackendUploadResponse>(
        "/upload",
        { method: "POST", body: formData },
        "Upload failed."
      );
      if (!result.document_id) {
        throw new UpstreamError("Upload failed.", 502);
      }
      return result;
    },

    async importUrl(url: string): Promise<BackendUploadResponse> {
      const result = await requestJson<BackendUploadResponse>(
        "/import/url",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url }),
        },
        "Could not import that URL."
      );
      if (!result.document_id) {
        throw new UpstreamError("Could not import that URL.", 502);
      }
      return result;
    },

    async getDocumentStatus(documentId: string): Promise<BackendStatusResponse> {
      const result = await requestJson<BackendStatusResponse>(
        `/documents/${documentId}`,
        { cache: "no-store" },
        "Could not fetch document status."
      );
      if (!result.status) {
        throw new UpstreamError("Could not fetch document status.", 502);
      }
      return result;
    },

    async getDocumentChunks(documentId: string): Promise<BackendChunk[]> {
      const result = await requestJson<{ chunks?: BackendChunk[] }>(
        `/documents/${documentId}/chunks`,
        { cache: "no-store" },
        "Could not load the document text."
      );
      return result.chunks ?? [];
    },

    async retryDocument(documentId: string): Promise<void> {
      await requestJson<{ status?: string }>(
        `/documents/${documentId}/retry`,
        { method: "POST", cache: "no-store" },
        "Could not retry indexing."
      );
    },

    async regenerateDocumentInsights(
      documentId: string
    ): Promise<BackendStatusResponse> {
      const result = await requestJson<BackendStatusResponse>(
        `/documents/${documentId}/insights/regenerate`,
        { method: "POST", cache: "no-store" },
        "Could not regenerate insights."
      );
      if (!result.status) {
        throw new UpstreamError("Could not regenerate insights.", 502);
      }
      return result;
    },

    async deleteDocument(documentId: string): Promise<void> {
      await requestJson<{ detail?: string }>(
        `/documents/${documentId}`,
        { method: "DELETE" },
        "Delete failed."
      );
    },

    async fetchDocumentFile(
      documentId: string,
      range?: string | null,
      ifRange?: string | null,
      view?: string | null
    ): Promise<BackendFileResponse> {
      const headers = new Headers();
      if (range) {
        headers.set("Range", range);
      }
      if (ifRange) {
        headers.set("If-Range", ifRange);
      }

      const query = view === "text" ? "?view=text" : "";
      const response = await rawFetch(`/documents/${documentId}/file${query}`, {
        headers,
        cache: "no-store",
      });

      // 416 is a valid range answer; forward it so PDF.js can recover.
      if (response.status === 416) {
        return {
          body: response.body ?? new ReadableStream<Uint8Array>(),
          status: 416,
          headers: response.headers,
        };
      }

      if (!response.ok || !response.body) {
        const result = (await response.json().catch(() => null)) as {
          detail?: string;
        } | null;
        throw toBackendError(
          response.status,
          result?.detail,
          "Could not load the document file."
        );
      }

      return {
        body: response.body,
        status: response.status,
        headers: response.headers,
      };
    },

    async openChatStream(
      documentId: string,
      message: string,
      history: ChatHistoryTurn[],
      mode: AnswerMode = "balanced"
    ): Promise<ReadableStream<Uint8Array>> {
      const response = await rawFetch("/chat/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          document_id: documentId,
          message,
          history,
          mode,
        }),
      });

      if (!response.ok || !response.body) {
        const result = (await response.json().catch(() => null)) as {
          detail?: string;
        } | null;
        throw toBackendError(
          response.status,
          result?.detail,
          "Chat request failed."
        );
      }

      return response.body;
    },
  };
}

export const backendClient = createBackendClient();
