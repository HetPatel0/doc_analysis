"use client";

import { useState } from "react";
import dynamic from "next/dynamic";
import { FileText, LoaderCircle, Trash2 } from "lucide-react";

import { DocumentInsights } from "@/components/document-insights";
import {
  SOURCE_KIND_LABEL,
  isPdfDocument,
  sourceKindOf,
  type DocumentSummary,
} from "@/lib/workspace-types";
import { cn } from "@/lib/utils";

/**
 * Same silhouette as the first PDF page, used while the workspace snapshot or
 * the viewer chunk is still loading. Keeping the pane occupied with paper
 * avoids the blank pane that used to flash before the document appeared.
 */
function PaperPlaceholder() {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-muted">
      <div className="flex h-[52px] shrink-0 items-center justify-between border-b border-border bg-card px-4">
        <div className="flex items-center gap-4">
          <div className="h-3 w-16 animate-pulse bg-border" />
          <div className="h-3 w-14 animate-pulse bg-border/60" />
        </div>
        <div className="h-3 w-28 animate-pulse bg-border/60" />
      </div>
      <div className="flex min-h-0 flex-1 justify-center px-5 py-6">
        <div className="flex h-full w-full max-w-[980px] flex-col gap-4 border border-border bg-card p-8">
          <div className="h-5 w-2/5 animate-pulse bg-border" />
          <div className="h-3 w-full animate-pulse bg-border/70" />
          <div className="h-3 w-11/12 animate-pulse bg-border/70" />
          <div className="h-3 w-4/5 animate-pulse bg-border/70" />
          <div className="mt-4 h-24 w-full animate-pulse border-l-2 border-primary/40 bg-accent/40" />
          <div className="h-3 w-full animate-pulse bg-border/60" />
          <div className="h-3 w-5/6 animate-pulse bg-border/60" />
        </div>
      </div>
    </div>
  );
}

const PdfViewer = dynamic(
  () => import("@/components/pdf-viewer").then((module) => module.PdfViewer),
  {
    ssr: false,
    loading: () => <PaperPlaceholder />,
  }
);

const TextViewer = dynamic(
  () => import("@/components/text-viewer").then((module) => module.TextViewer),
  {
    ssr: false,
    loading: () => (
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <LoaderCircle className="size-4 animate-spin text-muted-foreground/60" />
      </div>
    ),
  }
);

type DocumentPanelProps = {
  document: DocumentSummary | null;
  isLoading?: boolean;
  page: number;
  onPageChange: (page: number) => void;
  onClampPage?: (page: number) => void;
  /** 1-based text chunk, used by the plain-text viewer for citations. */
  chunk: number | null;
  /** Optional excerpt highlighted inside the PDF text layer (pairs with F02). */
  highlightText?: string | null;
  /** Incremented per citation click so repeated clicks replay scroll/pulse. */
  highlightNonce?: number;
  activeTab?: "document" | "insights";
  onTabChange?: (tab: "document" | "insights") => void;
  isDeleting?: boolean;
  onDelete?: () => void;
  isRetrying?: boolean;
  onRetry?: () => void;
};

export function DocumentPanel({
  document,
  isLoading = false,
  page,
  onPageChange,
  onClampPage,
  chunk,
  highlightText = null,
  highlightNonce = 0,
  activeTab,
  onTabChange,
  isDeleting = false,
  onDelete,
  isRetrying = false,
  onRetry,
}: DocumentPanelProps) {
  const [internalTab, setInternalTab] = useState<"document" | "insights">(
    "document"
  );
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(
    null
  );
  const tab = activeTab ?? internalTab;

  function selectTab(next: "document" | "insights") {
    setInternalTab(next);
    onTabChange?.(next);
  }

  if (!document) {
    // While the workspace snapshot is still in flight, show a paper-shaped
    // placeholder instead of the empty state. Without it the pane says
    // "No document selected" and then swaps to a PDF, which reads as flicker.
    if (isLoading) {
      return <PaperPlaceholder />;
    }

    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-3 bg-muted px-6 text-center">
        <div className="flex size-10 items-center justify-center border border-border bg-card">
          <FileText className="size-4 text-muted-foreground" />
        </div>
        <div className="flex flex-col gap-1">
          <p className="text-[13.5px] font-semibold text-foreground">
            No document selected
          </p>
          <p className="max-w-xs text-[12px] leading-5 text-muted-foreground">
            Upload a PDF, DOCX, TXT, or Markdown file to inspect it side by side
            with citation-linked answers.
          </p>
        </div>
      </div>
    );
  }

  const kind = sourceKindOf(document);
  const viewerLabel = SOURCE_KIND_LABEL[kind];
  const isPdf = isPdfDocument(document);
  const confirmingDelete = confirmingDeleteId === document.documentId;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-muted">
      <div className="flex h-[52px] shrink-0 items-center justify-between gap-3 border-b border-border bg-card px-4">
        <div role="tablist" aria-label="Document view" className="flex h-full shrink-0 items-center gap-5">
          <button
            type="button"
            role="tab"
            onClick={() => selectTab("document")}
            aria-selected={tab === "document"}
            className={cn(
              "relative flex h-full items-center gap-1.5 border-b-2 text-[12px] font-medium transition-colors",
              tab === "document"
                ? "border-primary text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground"
            )}
          >
            {viewerLabel}
          </button>

          <button
            type="button"
            role="tab"
            onClick={() => selectTab("insights")}
            aria-selected={tab === "insights"}
            className={cn(
              "relative flex h-full items-center gap-1.5 border-b-2 text-[12px] font-medium transition-colors",
              tab === "insights"
                ? "border-primary text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground"
            )}
          >
            Insights
          </button>
        </div>

        <div className="flex min-w-0 flex-1 items-center justify-end gap-2">
          <p
            title={document.fileName}
            className="hidden min-w-0 truncate font-mono text-[10px] tracking-[0.02em] text-muted-foreground sm:block"
          >
            {document.fileName}
          </p>
          {onDelete ? (
            confirmingDelete ? (
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={() => {
                    setConfirmingDeleteId(null);
                    onDelete();
                  }}
                  disabled={isDeleting}
                  className="inline-flex h-7 items-center bg-destructive px-2 text-[10px] font-medium uppercase tracking-[0.06em] text-destructive-foreground transition-opacity hover:opacity-90 disabled:opacity-40"
                >
                  {isDeleting ? "Deleting…" : "Confirm"}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmingDeleteId(null)}
                  disabled={isDeleting}
                  className="inline-flex h-7 items-center border border-border px-2 text-[10px] font-medium uppercase tracking-[0.06em] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmingDeleteId(document.documentId)}
                disabled={isDeleting}
                aria-label="Delete document"
                className="flex size-7 shrink-0 items-center justify-center border border-transparent text-muted-foreground transition-colors hover:border-border hover:bg-muted hover:text-destructive disabled:cursor-not-allowed disabled:opacity-40"
              >
                {isDeleting ? (
                  <LoaderCircle className="size-3.5 animate-spin" />
                ) : (
                  <Trash2 className="size-3.5" />
                )}
              </button>
            )
          ) : null}
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1">
        <div
          className={cn(
            "min-h-0 min-w-0 flex-1",
            tab === "document" ? "flex" : "hidden"
          )}
        >
          {/*
           * The uploaded file exists as soon as the backend accepts it, so the
           * document can open while indexing continues. Only a failed or
           * stalled document has no usable indexing state.
           */}
          {document.status === "failed" || document.stalled ? (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
              <LoaderCircle
                className={cn(
                  "size-4 text-muted-foreground/60",
                  isRetrying && "animate-spin"
                )}
              />
              <p className="text-[12px] text-muted-foreground">
                {document.status === "failed"
                  ? document.error || "This document could not be indexed."
                  : "Indexing stopped making progress."}
              </p>
              {onRetry ? (
                <button
                  type="button"
                  onClick={onRetry}
                  disabled={isRetrying}
                  className="mt-1 border border-border px-2.5 py-1 text-[11.5px] font-medium text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {isRetrying ? "Retrying…" : "Retry indexing"}
                </button>
              ) : null}
            </div>
          ) : isPdf ? (
            <PdfViewer
              key={document.documentId}
              documentId={document.documentId}
              fileUrl={`/api/documents/${document.documentId}/file`}
              page={page}
              onPageChange={onPageChange}
              onClampPage={onClampPage}
              highlightText={highlightText}
              highlightNonce={highlightNonce}
              isActive={tab === "document"}
            />
          ) : (
            <TextViewer
              key={document.documentId}
              documentId={document.documentId}
              chunk={chunk}
            />
          )}
        </div>

        <div
          className={cn(
            "min-h-0 min-w-0 flex-1",
            tab === "insights" ? "flex" : "hidden"
          )}
        >
          <DocumentInsights document={document} />
        </div>
      </div>
    </div>
  );
}
