"use client";

import { useRef, useState, useSyncExternalStore } from "react";
import dynamic from "next/dynamic";
import { AlertCircle, FileText, LoaderCircle, Search, Trash2 } from "lucide-react";

import { DocumentInsights } from "@/components/document-insights";
import type { PassageSelection } from "@/components/selection-toolbar";
import {
  SOURCE_KIND_LABEL,
  isPdfDocument,
  sourceKindOf,
  type DocumentSummary,
} from "@/lib/workspace-types";
import { cn } from "@/lib/utils";

/**
 * Same silhouette as the first PDF page, used while the workspace snapshot or
 * the viewer chunk is still loading.
 */
function PaperPlaceholder() {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-muted">
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-border/80 bg-background px-4">
        <div className="flex items-center gap-2">
          <div className="h-6 w-28 animate-pulse rounded-lg bg-secondary" />
        </div>
        <div className="h-3 w-28 animate-pulse rounded bg-secondary" />
      </div>
      <div className="flex min-h-0 flex-1 justify-center px-5 py-6">
        <div className="flex h-full w-full max-w-[980px] flex-col gap-4 rounded-md border border-border bg-card p-8 shadow-paper">
          <div className="h-5 w-2/5 animate-pulse rounded bg-secondary" />
          <div className="h-3 w-full animate-pulse rounded bg-secondary/80" />
          <div className="h-3 w-11/12 animate-pulse rounded bg-secondary/80" />
          <div className="h-3 w-4/5 animate-pulse rounded bg-secondary/80" />
          <div className="mt-4 h-24 w-full animate-pulse rounded-lg bg-secondary/60" />
          <div className="h-3 w-full animate-pulse rounded bg-secondary/70" />
          <div className="h-3 w-5/6 animate-pulse rounded bg-secondary/70" />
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
  aiDisabledReason?: string | null;
  onExplainSelection?: (selection: PassageSelection) => void;
  onAskSelection?: (selection: PassageSelection) => void;
};

const subscribeNoop = () => () => {};
const getIsMacClient = () =>
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
const getIsMacServer = () => false;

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
  aiDisabledReason = null,
  onExplainSelection,
  onAskSelection,
}: DocumentPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [internalTab, setInternalTab] = useState<"document" | "insights">(
    "document"
  );
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(
    null
  );
  const [searchOpenDocId, setSearchOpenDocId] = useState<string | null>(null);
  const isMac = useSyncExternalStore(
    subscribeNoop,
    getIsMacClient,
    getIsMacServer
  );
  const tab = activeTab ?? internalTab;

  function selectTab(next: "document" | "insights") {
    setInternalTab(next);
    onTabChange?.(next);
  }

  if (!document) {
    if (isLoading) {
      return <PaperPlaceholder />;
    }

    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-3 bg-muted px-6 text-center">
        <div className="flex size-10 items-center justify-center rounded-xl border border-border bg-card shadow-composer">
          <FileText className="size-4 text-muted-foreground" />
        </div>
        <div className="flex flex-col gap-1">
          <p className="text-[14px] font-medium text-foreground">
            No document selected
          </p>
          <p className="max-w-xs text-[12.5px] leading-relaxed text-muted-foreground">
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
  const canSearchPdf =
    isPdf &&
    tab === "document" &&
    document.status !== "failed" &&
    !document.stalled;
  const isSearchOpen = canSearchPdf && searchOpenDocId === document.documentId;
  const shortcutLabel = isMac ? "⌘F" : "Ctrl+F";

  return (
    <div
      ref={panelRef}
      className="@container/panel flex min-h-0 min-w-0 flex-1 flex-col bg-muted"
    >
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border/80 bg-background px-3.5">
        <div
          role="tablist"
          aria-label="Document view"
          className="flex shrink-0 items-center rounded-lg bg-secondary/90 p-0.5"
        >
          <button
            type="button"
            role="tab"
            onClick={() => selectTab("document")}
            aria-selected={tab === "document"}
            className={cn(
              "inline-flex h-7 items-center rounded-md px-2.5 text-[12.5px] font-medium transition-all",
              tab === "document"
                ? "bg-card text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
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
              "inline-flex h-7 items-center rounded-md px-2.5 text-[12.5px] font-medium transition-all",
              tab === "insights"
                ? "bg-card text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            Insights
          </button>
        </div>

        <div className="flex min-w-0 flex-1 items-center justify-end gap-1.5">
          {canSearchPdf && !confirmingDelete ? (
            <button
              type="button"
              onClick={() =>
                setSearchOpenDocId((current) =>
                  current === document.documentId ? null : document.documentId
                )
              }
              aria-label="Find in PDF"
              aria-pressed={isSearchOpen}
              aria-keyshortcuts="Control+F Meta+F"
              title={`Find in PDF (${shortcutLabel})`}
              className={cn(
                "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-[12px] font-medium transition-colors",
                isSearchOpen
                  ? "border-evidence/40 bg-accent text-accent-foreground"
                  : "border-border-strong bg-secondary/70 text-muted-foreground hover:bg-secondary hover:text-foreground"
              )}
            >
              <Search className="size-3.5 shrink-0" />
              <span className="hidden whitespace-nowrap @[370px]/panel:inline">
                Find in PDF
              </span>
              <span className="whitespace-nowrap @[370px]/panel:hidden">
                Find
              </span>
              <kbd
                className={cn(
                  "ml-0.5 hidden items-center rounded border px-1 py-0.5 font-mono text-[10px] leading-none @[440px]/panel:inline-flex",
                  isSearchOpen
                    ? "border-evidence/30 bg-background/70 text-accent-foreground"
                    : "border-border bg-background/80 text-muted-foreground"
                )}
              >
                {shortcutLabel}
              </kbd>
            </button>
          ) : (
            <p
              title={document.fileName}
              className="hidden min-w-0 truncate text-[12px] text-muted-foreground sm:block"
            >
              {document.fileName}
            </p>
          )}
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
                  className="inline-flex h-7 items-center rounded-md bg-destructive px-2.5 text-[12px] font-medium text-destructive-foreground transition-opacity hover:opacity-90 disabled:opacity-40"
                >
                  {isDeleting ? "Deleting…" : "Confirm"}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmingDeleteId(null)}
                  disabled={isDeleting}
                  className="inline-flex h-7 items-center rounded-md px-2.5 text-[12px] font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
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
                title="Delete document"
                className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive disabled:cursor-not-allowed disabled:opacity-40"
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
          {document.status === "failed" || document.stalled ? (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
              {isRetrying ? (
                <LoaderCircle className="size-5 animate-spin text-muted-foreground/70" />
              ) : (
                <AlertCircle className="size-5 text-destructive/80" />
              )}
              <p className="max-w-[360px] text-balance text-[13px] leading-relaxed text-muted-foreground">
                {document.status === "failed"
                  ? document.error || "This document could not be indexed."
                  : "Indexing stopped making progress."}
              </p>
              {onRetry ? (
                <button
                  type="button"
                  onClick={onRetry}
                  disabled={isRetrying}
                  className="rounded-lg border border-border-strong bg-card px-3 py-1.5 text-[12.5px] font-medium text-foreground transition-colors hover:bg-secondary disabled:cursor-not-allowed disabled:opacity-50"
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
              isSearchOpen={isSearchOpen}
              onSearchOpenChange={(open) =>
                setSearchOpenDocId(open ? document.documentId : null)
              }
              shortcutScopeRef={panelRef}
              fileName={document.fileName}
              aiDisabledReason={aiDisabledReason}
              onExplainSelection={onExplainSelection}
              onAskSelection={onAskSelection}
            />
          ) : (
            <TextViewer
              key={document.documentId}
              documentId={document.documentId}
              chunk={chunk}
              fileName={document.fileName}
              isActive={tab === "document"}
              aiDisabledReason={aiDisabledReason}
              onExplainSelection={onExplainSelection}
              onAskSelection={onAskSelection}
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
