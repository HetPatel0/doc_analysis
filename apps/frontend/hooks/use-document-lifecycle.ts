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

export type UploadPhase = "idle" | "uploading" | "saving" | "importing";

type ErrorResponse = { detail?: string };

type UseDocumentLifecycleOptions = {
  document: DocumentSummary | null;
  setDocument: (doc: DocumentSummary | null) => void;
  refreshWorkspace: () => Promise<unknown>;
  isDocumentDeleted?: (documentId: string) => boolean;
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
  isDocumentDeleted,
  onStatusMessage,
  onGuestLimitReached,
  onReady,
}: UseDocumentLifecycleOptions) {
  const [uploadPhase, setUploadPhase] = useState<UploadPhase>("idle");
  const [uploadingFileName, setUploadingFileName] = useState<string | null>(
    null
  );
  const [uploadProgress, setUploadProgress] = useState(0);
  const [retryingDocumentId, setRetryingDocumentId] = useState<string | null>(
    null
  );
  const [regeneratingInsightsDocumentId, setRegeneratingInsightsDocumentId] =
    useState<string | null>(null);
  const isPreparing = uploadPhase !== "idle";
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
          if (cancelled || isDocumentDeleted?.(activeDocumentId!)) {
            return;
          }
          const result = await fetchDocumentStatus(activeDocumentId!);
          if (cancelled || isDocumentDeleted?.(activeDocumentId!)) {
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
  }, [activeDocumentId, document, isDocumentDeleted, setDocument]);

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
        if (!cancelled && !isDocumentDeleted?.(activeDocumentId)) {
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
    isDocumentDeleted,
    setDocument,
  ]);

  const pollDocumentStatus = useCallback(
    async (documentId: string) => {
      for (let attempt = 0; attempt < 90; attempt += 1) {
        const delay = attempt < 10 ? 1000 : attempt < 30 ? 2000 : 5000;
        await new Promise((resolve) => setTimeout(resolve, delay));
        if (isDocumentDeleted?.(documentId)) {
          return;
        }

        const result = await fetchDocumentStatus(documentId);
        if (isDocumentDeleted?.(documentId)) {
          return;
        }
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
    [isDocumentDeleted, onStatusMessage, refreshWorkspace, setDocument]
  );

  const uploadFile = useCallback(
    async (file: File) => {
      const validationError = validateUploadFile(file);
      if (validationError) {
        onStatusMessage(validationError);
        return;
      }

      setUploadPhase("uploading");
      setUploadingFileName(file.name);
      setUploadProgress(0);

      let uploadedDocumentId: string;
      try {
        const result = await uploadDocumentWithProgress(file, (percent) => {
          setUploadProgress(percent);
          if (percent >= 100) {
            setUploadPhase("saving");
          }
        });
        if (!result.document) {
          throw new Error("Could not upload the document.");
        }

        uploadedDocumentId = result.document.documentId;
        setDocument(result.document);
        void refreshWorkspace().catch(() => undefined);
      } catch (error) {
        const message = toErrorMessage(error, "Could not upload the document.");
        onStatusMessage(message);
        if (/guest mode/i.test(message)) {
          onGuestLimitReached?.();
        }
        return;
      } finally {
        setUploadPhase("idle");
        setUploadingFileName(null);
        setUploadProgress(0);
      }

      try {
        await pollDocumentStatus(uploadedDocumentId);
        onReady?.();
      } catch (error) {
        onStatusMessage(
          toErrorMessage(error, "Could not finish indexing the document.")
        );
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

      setUploadPhase("importing");
      setUploadingFileName(null);

      let importedDocumentId: string;
      try {
        const result = await importDocumentFromUrl(url);
        if (!result.document) {
          return "Could not import that page.";
        }

        importedDocumentId = result.document.documentId;
        setDocument(result.document);
        void refreshWorkspace().catch(() => undefined);
      } catch (error) {
        const message = toErrorMessage(error, "Could not import that page.");
        onStatusMessage(message);
        if (/guest mode/i.test(message)) {
          onGuestLimitReached?.();
        }
        return message;
      } finally {
        setUploadPhase("idle");
      }

      void pollDocumentStatus(importedDocumentId)
        .then(() => {
          onReady?.();
        })
        .catch((error) => {
          onStatusMessage(
            toErrorMessage(error, "Could not finish indexing that page.")
          );
        });
      return null;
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

  const regenerateInsights = useCallback(async () => {
    const documentId = document?.documentId;
    if (!documentId || document?.status !== "ready") {
      return;
    }
    if (regeneratingInsightsDocumentId === documentId) {
      return;
    }

    setRegeneratingInsightsDocumentId(documentId);
    detailsFetchedRef.current = null;

    try {
      const response = await fetch(
        `/api/documents/${documentId}/insights/regenerate`,
        { method: "POST" }
      );
      const result =
        ((await response.json()) as DocumentSummary & ErrorResponse) ?? {};

      if (!response.ok || !result.documentId) {
        throw new Error(result.detail ?? "Could not regenerate insights.");
      }

      if (!isDocumentDeleted?.(documentId)) {
        setDocument({ ...result, insightsStatus: result.insightsStatus ?? "pending" });
      }
    } catch (error) {
      onStatusMessage(toErrorMessage(error, "Could not regenerate insights."));
    } finally {
      setRegeneratingInsightsDocumentId((current) =>
        current === documentId ? null : current
      );
    }
  }, [
    document?.documentId,
    document?.status,
    isDocumentDeleted,
    onStatusMessage,
    regeneratingInsightsDocumentId,
    setDocument,
  ]);

  return {
    isPreparing,
    uploadPhase,
    uploadingFileName,
    uploadProgress,
    retryingDocumentId,
    regeneratingInsightsDocumentId,
    uploadFile,
    importUrl,
    retryDocument,
    regenerateInsights,
  };
}
