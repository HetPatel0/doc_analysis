"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { toErrorMessage } from "@/lib/errors";
import {
  importDocumentFromUrl,
  uploadDocumentWithProgress,
  validateUploadFile,
} from "@/lib/upload";
import {
  hasDocumentInsights,
  type DocumentSummary,
} from "@/lib/workspace-types";

type ErrorResponse = { detail?: string };

type UseDocumentLifecycleOptions = {
  document: DocumentSummary | null;
  setDocument: (doc: DocumentSummary | null) => void;
  refreshWorkspace: () => Promise<unknown>;
  onStatusMessage: (text: string) => void;
  onGuestLimitReached?: () => void;
  onReady?: () => void;
};

async function fetchDocumentStatus(documentId: string): Promise<DocumentSummary> {
  const response = await fetch(`/api/documents/${documentId}`, {
    cache: "no-store",
  });
  const result =
    ((await response.json()) as DocumentSummary & ErrorResponse) ?? {};

  if (!response.ok || !result.documentId) {
    throw new Error(result.detail ?? "Could not fetch document status.");
  }

  return result;
}

export function useDocumentLifecycle({
  document,
  setDocument,
  refreshWorkspace,
  onStatusMessage,
  onGuestLimitReached,
  onReady,
}: UseDocumentLifecycleOptions) {
  const [isPreparing, setIsPreparing] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [retryingDocumentId, setRetryingDocumentId] = useState<string | null>(
    null
  );
  const detailsFetchedRef = useRef<string | null>(null);
  const activeDocumentId = document?.documentId ?? null;

  // Poll for optional insights once a document reaches `ready`.
  useEffect(() => {
    if (
      !activeDocumentId ||
      document?.status !== "ready" ||
      document?.detailsPending
    ) {
      return;
    }
    if (detailsFetchedRef.current === activeDocumentId) {
      return;
    }
    if (
      (document.insightsStatus && document.insightsStatus !== "pending") ||
      (!document.insightsStatus && hasDocumentInsights(document))
    ) {
      detailsFetchedRef.current = activeDocumentId;
      return;
    }

    detailsFetchedRef.current = activeDocumentId;
    let cancelled = false;

    async function loadDocumentDetails() {
      try {
        for (let attempt = 0; attempt < 40; attempt += 1) {
          const result = await fetchDocumentStatus(activeDocumentId!);
          if (cancelled) {
            return;
          }

          setDocument(result);

          if (result.insightsStatus && result.insightsStatus !== "pending") {
            return;
          }
          if (!result.insightsStatus && hasDocumentInsights(result)) {
            return;
          }

          const delay = attempt < 10 ? 1000 : 3000;
          await new Promise((resolve) => setTimeout(resolve, delay));
          if (cancelled) {
            return;
          }
        }

        detailsFetchedRef.current = null;
      } catch {
        if (!cancelled) {
          detailsFetchedRef.current = null;
        }
      }
    }

    void loadDocumentDetails();
    return () => {
      cancelled = true;
    };
  }, [activeDocumentId, document, setDocument]);

  // Surface crashed/stalled indexing runs restored from a workspace snapshot.
  useEffect(() => {
    if (
      !activeDocumentId ||
      document?.detailsPending ||
      (document?.status !== "queued" && document?.status !== "indexing") ||
      document?.stalled
    ) {
      return;
    }

    let cancelled = false;

    void fetchDocumentStatus(activeDocumentId)
      .then((result) => {
        if (!cancelled) {
          setDocument(result);
        }
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [
    activeDocumentId,
    document?.detailsPending,
    document?.status,
    document?.stalled,
    setDocument,
  ]);

  const pollDocumentStatus = useCallback(
    async (documentId: string) => {
      for (let attempt = 0; attempt < 90; attempt += 1) {
        const delay = attempt < 10 ? 1000 : attempt < 30 ? 2000 : 5000;
        await new Promise((resolve) => setTimeout(resolve, delay));

        const result = await fetchDocumentStatus(documentId);
        setDocument(result);

        if (result.stalled) {
          onStatusMessage(
            'Indexing stopped making progress. Use "Retry indexing" in the document pane.'
          );
          return;
        }

        if (result.status === "ready") {
          await refreshWorkspace().catch(() => undefined);
          onStatusMessage(
            `The document is ready. Indexed ${result.chunksIndexed ?? 0} chunks from "${result.fileName}".`
          );
          return;
        }

        if (result.status === "failed") {
          throw new Error(
            result.error ||
              "Document indexing failed. Please try another document."
          );
        }
      }

      throw new Error("Indexing is taking too long. Please try again shortly.");
    },
    [onStatusMessage, refreshWorkspace, setDocument]
  );

  const uploadFile = useCallback(
    async (file: File) => {
      const validationError = validateUploadFile(file);
      if (validationError) {
        onStatusMessage(validationError);
        return;
      }

      setIsPreparing(true);
      setUploadProgress(0);

      try {
        const result = await uploadDocumentWithProgress(file, setUploadProgress);
        if (!result.document) {
          throw new Error("Could not upload the document.");
        }

        setDocument(result.document);
        await refreshWorkspace().catch(() => undefined);
        await pollDocumentStatus(result.document.documentId);
        onReady?.();
      } catch (error) {
        const message = toErrorMessage(error, "Could not upload the document.");
        onStatusMessage(message);
        if (/guest mode/i.test(message)) {
          onGuestLimitReached?.();
        }
      } finally {
        setIsPreparing(false);
        setUploadProgress(0);
      }
    },
    [
      onGuestLimitReached,
      onReady,
      onStatusMessage,
      pollDocumentStatus,
      refreshWorkspace,
      setDocument,
    ]
  );

  const importUrl = useCallback(
    async (url: string): Promise<string | null> => {
      if (isPreparing) {
        return "Another document is still being added.";
      }

      setIsPreparing(true);

      try {
        const result = await importDocumentFromUrl(url);
        if (!result.document) {
          return "Could not import that page.";
        }

        setDocument(result.document);
        await refreshWorkspace().catch(() => undefined);
        await pollDocumentStatus(result.document.documentId);
        onReady?.();
        return null;
      } catch (error) {
        const message = toErrorMessage(error, "Could not import that page.");
        onStatusMessage(message);
        if (/guest mode/i.test(message)) {
          onGuestLimitReached?.();
        }
        return message;
      } finally {
        setIsPreparing(false);
      }
    },
    [
      isPreparing,
      onGuestLimitReached,
      onReady,
      onStatusMessage,
      pollDocumentStatus,
      refreshWorkspace,
      setDocument,
    ]
  );

  const retryDocument = useCallback(async () => {
    const documentId = document?.documentId;
    if (!documentId || retryingDocumentId) {
      return;
    }

    setRetryingDocumentId(documentId);
    detailsFetchedRef.current = null;

    try {
      const response = await fetch(`/api/documents/${documentId}/retry`, {
        method: "POST",
      });
      const result =
        ((await response.json()) as DocumentSummary & ErrorResponse) ?? {};

      if (!response.ok || !result.documentId) {
        throw new Error(result.detail ?? "Could not retry indexing.");
      }

      setDocument({ ...result, stalled: false });
      await refreshWorkspace().catch(() => undefined);
      onStatusMessage(`Retrying indexing for "${result.fileName}".`);
      await pollDocumentStatus(documentId);
      onReady?.();
    } catch (error) {
      onStatusMessage(toErrorMessage(error, "Could not retry indexing."));
    } finally {
      setRetryingDocumentId(null);
    }
  }, [
    document?.documentId,
    onReady,
    onStatusMessage,
    pollDocumentStatus,
    refreshWorkspace,
    retryingDocumentId,
    setDocument,
  ]);

  return {
    isPreparing,
    uploadProgress,
    retryingDocumentId,
    uploadFile,
    importUrl,
    retryDocument,
  };
}
