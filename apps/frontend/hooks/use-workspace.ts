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
    insightsCoverage:
      next.insightsCoverage !== undefined && next.insightsCoverage !== null
        ? next.insightsCoverage
        : previous.insightsCoverage,
    error: next.error ?? previous.error,
    insightsStatus: next.insightsStatus ?? previous.insightsStatus,
    stalled: next.stalled ?? previous.stalled,
  };
  cache.set(next.documentId, merged);
  return merged;
}

/**
 * Remove documents that are deleted or currently being deleted so an in-flight
 * workspace snapshot or switch response can never resurrect a deleted row.
 */
function stripDeletedFromWorkspace(
  state: WorkspaceState,
  deletedIds: Set<string>,
  currentActive: DocumentSummary | null
): WorkspaceState {
  if (deletedIds.size === 0) {
    return state;
  }

  const documents = state.documents.filter(
    (item) => !deletedIds.has(item.documentId)
  );
  const activeWasDeleted =
    state.activeDocument !== null &&
    deletedIds.has(state.activeDocument.documentId);

  if (!activeWasDeleted && documents.length === state.documents.length) {
    return state;
  }

  const fallbackActive =
    currentActive &&
    !deletedIds.has(currentActive.documentId) &&
    documents.some((item) => item.documentId === currentActive.documentId)
      ? currentActive
      : (documents[0] ?? null);

  return {
    ...state,
    documents,
    activeDocument: activeWasDeleted ? fallbackActive : state.activeDocument,
  };
}

export function useWorkspace() {
  const [workspace, setWorkspace] = useState<WorkspaceState | null>(null);
  const [document, setDocumentState] = useState<DocumentSummary | null>(null);
  const [isWorkspaceLoading, setIsWorkspaceLoading] = useState(true);
  const [deletingIds, setDeletingIds] = useState<Set<string>>(
    () => new Set()
  );
  const detailsCacheRef = useRef<Map<string, DocumentSummary>>(new Map());
  const deletingIdsRef = useRef<Set<string>>(new Set());
  const deletedIdsRef = useRef<Set<string>>(new Set());
  const selectSeqRef = useRef(0);
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const documentRef = useRef(document);
  documentRef.current = document;

  const isDocumentDeleted = useCallback(
    (documentId: string) => deletedIdsRef.current.has(documentId),
    []
  );

  const setDocument = useCallback(
    (
      action:
        | DocumentSummary
        | null
        | ((current: DocumentSummary | null) => DocumentSummary | null)
    ) => {
      setDocumentState((current) => {
        const resolved = typeof action === "function" ? action(current) : action;
        if (resolved && deletedIdsRef.current.has(resolved.documentId)) {
          return current;
        }
        if (resolved) {
          detailsCacheRef.current.set(resolved.documentId, resolved);
        }
        documentRef.current = resolved;
        return resolved;
      });
    },
    []
  );

  const refresh = useCallback(async (): Promise<WorkspaceState | null> => {
    setIsWorkspaceLoading(true);

    try {
      const raw = await fetchWorkspaceSnapshot();
      const result = stripDeletedFromWorkspace(
        raw,
        deletedIdsRef.current,
        documentRef.current
      );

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
      return result;
    } catch (error) {
      reportError(error, { scope: "useWorkspace.refresh" });
      throw error;
    } finally {
      setIsWorkspaceLoading(false);
    }
  }, []);

  const deleteDocument = useCallback(async (documentId: string) => {
    if (deletingIdsRef.current.has(documentId)) {
      return;
    }

    const previousWorkspace = workspaceRef.current;
    const previousDocument = documentRef.current;
    const previousIndex =
      previousWorkspace?.documents.findIndex(
        (item) => item.documentId === documentId
      ) ?? -1;
    const previousSummary =
      previousIndex >= 0 && previousWorkspace
        ? previousWorkspace.documents[previousIndex]
        : null;
    const previousCachedDetails =
      detailsCacheRef.current.get(documentId) ?? null;
    const wasActive = previousDocument?.documentId === documentId;
    const startSelectSeq = selectSeqRef.current;

    deletingIdsRef.current.add(documentId);
    setDeletingIds(new Set(deletingIdsRef.current));
    deletedIdsRef.current.add(documentId);

    // Apply removal optimistically so the UI responds immediately without
    // waiting on backend/DB round-trips or firing a follow-up workspace fetch.
    if (previousWorkspace) {
      const nextDocuments = previousWorkspace.documents.filter(
        (item) => item.documentId !== documentId
      );
      const nextActiveSummary = wasActive
        ? (nextDocuments[0] ?? null)
        : previousWorkspace.activeDocument;
      const nextWorkspace: WorkspaceState = {
        ...previousWorkspace,
        documents: nextDocuments,
        activeDocument: nextActiveSummary,
      };
      workspaceRef.current = nextWorkspace;
      setWorkspace(nextWorkspace);

      if (wasActive) {
        const mergedNext = mergeDocumentDetails(
          nextActiveSummary,
          null,
          detailsCacheRef.current
        );
        documentRef.current = mergedNext;
        setDocumentState(mergedNext);
      }
    } else if (wasActive) {
      documentRef.current = null;
      setDocumentState(null);
    }

    try {
      const response = await fetch(`/api/documents/${documentId}`, {
        method: "DELETE",
      });
      const result = ((await response.json().catch(() => null)) ??
        {}) as ErrorResponse;

      if (!response.ok) {
        throw new Error(result.detail ?? "Could not delete the document.");
      }

      // Only purge local caches after the server confirms deletion so a
      // rollback restores PDF bytes and chat history with zero re-fetching.
      detailsCacheRef.current.delete(documentId);
      invalidatePdfCache(documentId);
      clearCachedMessages(documentId);
    } catch (error) {
      // Roll back optimistic state cleanly.
      deletedIdsRef.current.delete(documentId);
      if (previousCachedDetails) {
        detailsCacheRef.current.set(documentId, previousCachedDetails);
      }

      const restoreActive =
        wasActive && selectSeqRef.current === startSelectSeq;

      setWorkspace((current) => {
        if (!current) {
          return previousWorkspace;
        }
        if (
          !previousSummary ||
          current.documents.some((item) => item.documentId === documentId)
        ) {
          return restoreActive
            ? { ...current, activeDocument: previousSummary ?? current.activeDocument }
            : current;
        }
        const nextDocuments = [...current.documents];
        const insertAt = Math.min(
          Math.max(previousIndex, 0),
          nextDocuments.length
        );
        nextDocuments.splice(insertAt, 0, previousSummary);
        const restored: WorkspaceState = {
          ...current,
          documents: nextDocuments,
          activeDocument: restoreActive
            ? previousSummary
            : current.activeDocument,
        };
        workspaceRef.current = restored;
        return restored;
      });

      if (restoreActive) {
        documentRef.current = previousDocument;
        setDocumentState(previousDocument);
      }

      reportError(error, { scope: "useWorkspace.deleteDocument" });
      throw error;
    } finally {
      deletingIdsRef.current.delete(documentId);
      setDeletingIds(new Set(deletingIdsRef.current));
    }
  }, []);

  const selectDocument = useCallback(async (documentId: string) => {
    if (deletedIdsRef.current.has(documentId)) {
      return null;
    }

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
      const raw =
        ((await response.json()) as WorkspaceState & ErrorResponse) ?? {};

      if (!response.ok) {
        throw new Error(raw.detail ?? "Could not switch documents.");
      }

      if (seq === selectSeqRef.current) {
        const result = stripDeletedFromWorkspace(
          raw,
          deletedIdsRef.current,
          documentRef.current
        );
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
        return result;
      }
      return raw;
    } catch (error) {
      if (
        seq === selectSeqRef.current &&
        optimisticTarget &&
        previousWorkspace
      ) {
        const restored = stripDeletedFromWorkspace(
          previousWorkspace,
          deletedIdsRef.current,
          documentRef.current
        );
        workspaceRef.current = restored;
        setWorkspace(restored);
        const restoredDoc =
          previousDocument &&
          !deletedIdsRef.current.has(previousDocument.documentId)
            ? previousDocument
            : restored.activeDocument;
        documentRef.current = restoredDoc;
        setDocumentState(restoredDoc);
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
    isDeleting: deletingIds.size > 0,
    isDocumentDeleted,
    refresh,
    deleteDocument,
    selectDocument,
  };
}
