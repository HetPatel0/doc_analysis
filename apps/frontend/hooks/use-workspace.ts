"use client";

import { useCallback, useRef, useState } from "react";

import { clearCachedMessages } from "@/lib/chat-cache";
import { reportError } from "@/lib/errors";
import { invalidatePdfCache } from "@/lib/pdf-cache";
import {
  hasDocumentInsights,
  type DocumentSummary,
  type WorkspaceState,
} from "@/lib/workspace-types";

type ErrorResponse = { detail?: string };

/**
 * Collapse concurrent snapshot requests (React StrictMode double-mounts in dev,
 * plus overlapping refreshes) into one network call.
 */
let inFlightWorkspace: Promise<WorkspaceState> | null = null;

function fetchWorkspaceSnapshot(): Promise<WorkspaceState> {
  if (!inFlightWorkspace) {
    inFlightWorkspace = (async () => {
      const response = await fetch("/api/workspace", { cache: "no-store" });
      const result =
        ((await response.json()) as WorkspaceState & ErrorResponse) ?? {};

      if (!response.ok) {
        throw new Error(result.detail ?? "Could not load workspace.");
      }

      return result;
    })().finally(() => {
      inFlightWorkspace = null;
    });
  }

  return inFlightWorkspace;
}

/**
 * Workspace snapshots do not carry generated insights. Keep the details we
 * already fetched for a document instead of clobbering them on refresh or
 * when switching away and back.
 */
function mergeDocumentDetails(
  next: DocumentSummary | null,
  current: DocumentSummary | null,
  cache: Map<string, DocumentSummary>
): DocumentSummary | null {
  if (!next) {
    return next;
  }

  const cached = cache.get(next.documentId) ?? null;

  if (hasDocumentInsights(next)) {
    const merged: DocumentSummary = {
      ...next,
      sourceKind: next.sourceKind ?? cached?.sourceKind,
      mimeType: next.mimeType ?? cached?.mimeType,
    };
    cache.set(next.documentId, merged);
    return merged;
  }

  const previous =
    cached ??
    (current?.documentId === next.documentId ? current : null);

  if (!previous) {
    cache.set(next.documentId, next);
    return next;
  }

  const merged: DocumentSummary = {
    ...next,
    sourceKind: next.sourceKind ?? previous.sourceKind,
    mimeType: next.mimeType ?? previous.mimeType,
    summary: next.summary ?? previous.summary,
    keyPoints:
      (next.keyPoints?.length ?? 0) > 0 ? next.keyPoints : previous.keyPoints,
    actionItems:
      (next.actionItems?.length ?? 0) > 0
        ? next.actionItems
        : previous.actionItems,
    quiz: (next.quiz?.length ?? 0) > 0 ? next.quiz : previous.quiz,
    error: next.error ?? previous.error,
    insightsStatus: next.insightsStatus ?? previous.insightsStatus,
    stalled: next.stalled ?? previous.stalled,
  };
  cache.set(next.documentId, merged);
  return merged;
}

export function useWorkspace() {
  const [workspace, setWorkspace] = useState<WorkspaceState | null>(null);
  const [document, setDocumentState] = useState<DocumentSummary | null>(null);
  const [isWorkspaceLoading, setIsWorkspaceLoading] = useState(true);
  const [isDeleting, setIsDeleting] = useState(false);
  const detailsCacheRef = useRef<Map<string, DocumentSummary>>(new Map());
  const selectSeqRef = useRef(0);
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const documentRef = useRef(document);
  documentRef.current = document;

  const setDocument = useCallback(
    (
      action:
        | DocumentSummary
        | null
        | ((current: DocumentSummary | null) => DocumentSummary | null)
    ) => {
      setDocumentState((current) => {
        const resolved = typeof action === "function" ? action(current) : action;
        if (resolved) {
          detailsCacheRef.current.set(resolved.documentId, resolved);
        }
        return resolved;
      });
    },
    []
  );

  const refresh = useCallback(async (): Promise<WorkspaceState | null> => {
    setIsWorkspaceLoading(true);

    try {
      const result = await fetchWorkspaceSnapshot();

      setWorkspace(result);
      setDocumentState((current) => {
        const merged = mergeDocumentDetails(
          result.activeDocument,
          current,
          detailsCacheRef.current
        );
        documentRef.current = merged;
        return merged;
      });
      return result;
    } catch (error) {
      reportError(error, { scope: "useWorkspace.refresh" });
      throw error;
    } finally {
      setIsWorkspaceLoading(false);
    }
  }, []);

  const deleteDocument = useCallback(async (documentId: string) => {
    setIsDeleting(true);

    try {
      const response = await fetch(`/api/documents/${documentId}`, {
        method: "DELETE",
      });
      const result = ((await response.json()) as ErrorResponse) ?? {};

      if (!response.ok) {
        throw new Error(result.detail ?? "Could not delete the document.");
      }

      detailsCacheRef.current.delete(documentId);
      invalidatePdfCache(documentId);
      clearCachedMessages(documentId);
      setDocumentState(null);
    } catch (error) {
      reportError(error, { scope: "useWorkspace.deleteDocument" });
      throw error;
    } finally {
      setIsDeleting(false);
    }
  }, []);

  const selectDocument = useCallback(async (documentId: string) => {
    const seq = ++selectSeqRef.current;
    const previousWorkspace = workspaceRef.current;
    const previousDocument = documentRef.current;
    const optimisticTarget =
      previousWorkspace?.documents.find(
        (item) => item.documentId === documentId
      ) ?? null;

    // Switch the visible document immediately. The chat history and PDF
    // viewer start loading in parallel with persisting the selection.
    if (optimisticTarget && previousWorkspace) {
      const merged = mergeDocumentDetails(
        optimisticTarget,
        previousDocument,
        detailsCacheRef.current
      );
      const optimistic = merged
        ? { ...merged, detailsPending: true }
        : null;
      const optimisticWorkspace: WorkspaceState = {
        ...previousWorkspace,
        activeDocument: optimisticTarget,
      };
      workspaceRef.current = optimisticWorkspace;
      documentRef.current = optimistic;
      setWorkspace(optimisticWorkspace);
      setDocumentState(optimistic);
    }

    try {
      const response = await fetch("/api/workspace", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ documentId }),
      });
      const result =
        ((await response.json()) as WorkspaceState & ErrorResponse) ?? {};

      if (!response.ok) {
        throw new Error(result.detail ?? "Could not switch documents.");
      }

      if (seq === selectSeqRef.current) {
        workspaceRef.current = result;
        setWorkspace(result);
        setDocumentState((current) => {
          const merged = mergeDocumentDetails(
            result.activeDocument,
            current,
            detailsCacheRef.current
          );
          documentRef.current = merged;
          return merged;
        });
      }
      return result;
    } catch (error) {
      if (
        seq === selectSeqRef.current &&
        optimisticTarget &&
        previousWorkspace
      ) {
        workspaceRef.current = previousWorkspace;
        documentRef.current = previousDocument;
        setWorkspace(previousWorkspace);
        setDocumentState(previousDocument);
      }
      reportError(error, { scope: "useWorkspace.selectDocument" });
      throw error;
    }
  }, []);

  return {
    workspace,
    document,
    setDocument,
    isWorkspaceLoading,
    isDeleting,
    refresh,
    deleteDocument,
    selectDocument,
  };
}
