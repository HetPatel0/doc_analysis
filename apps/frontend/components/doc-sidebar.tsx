"use client";

import { useState } from "react";
import {
  BookOpen,
  Check,
  FileText,
  Link2,
  LoaderCircle,
  LogIn,
  LogOut,
  Moon,
  Plus,
  Sun,
  Trash2,
  X,
} from "lucide-react";

import { ScrollArea } from "@/components/scroll-area";
import {
  SOURCE_KIND_LABEL,
  sourceKindOf,
  type DocumentSummary,
} from "@/lib/workspace-types";
import { cn } from "@/lib/utils";

type DocSidebarProps = {
  documents: DocumentSummary[];
  activeDocumentId: string | null;
  deletingDocumentId?: string | null;
  uploadDisabled?: boolean;
  isUploading?: boolean;
  remainingChats: number | null;
  isAuthenticated: boolean;
  userEmail?: string | null;
  theme: "light" | "dark";
  onSelect: (documentId: string) => void;
  onPrefetch?: (documentId: string) => void;
  onDelete: (documentId: string) => void;
  onUpload: () => void;
  onImport: () => void;
  onToggleTheme: () => void;
  onSignIn: () => void;
  onSignUp: () => void;
  onSignOut: () => void;
};

const statusLabel: Record<DocumentSummary["status"], string> = {
  queued: "Queued",
  indexing: "Indexing",
  ready: "Ready",
  failed: "Failed",
};

const statusTone: Record<DocumentSummary["status"], string> = {
  queued: "bg-muted-foreground/50",
  indexing: "bg-amber-500 animate-pulse",
  ready: "bg-emerald-500",
  failed: "bg-destructive",
};

export function DocSidebar({
  documents,
  activeDocumentId,
  deletingDocumentId,
  uploadDisabled = false,
  isUploading = false,
  remainingChats,
  isAuthenticated,
  userEmail,
  theme,
  onSelect,
  onPrefetch,
  onDelete,
  onUpload,
  onImport,
  onToggleTheme,
  onSignIn,
  onSignUp,
  onSignOut,
}: DocSidebarProps) {
  const [confirmingId, setConfirmingId] = useState<string | null>(null);

  return (
    <aside className="hidden h-full w-[260px] shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground xl:flex">
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 px-3.5">
        <div className="flex min-w-0 items-center gap-2">
          <div className="flex size-6 shrink-0 items-center justify-center rounded-md bg-sidebar-primary text-sidebar-primary-foreground">
            <BookOpen className="size-3.5" strokeWidth={2} />
          </div>
          <span className="truncate text-[13.5px] font-semibold tracking-tight text-sidebar-accent-foreground">
            Bookify
          </span>
        </div>

        <button
          type="button"
          onClick={onToggleTheme}
          aria-label="Toggle theme"
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
        >
          {theme === "dark" ? (
            <Sun className="size-3.5" />
          ) : (
            <Moon className="size-3.5" />
          )}
        </button>
      </div>

      <div className="flex flex-col gap-1 px-2.5 pb-3 pt-1">
        <button
          type="button"
          onClick={onUpload}
          disabled={uploadDisabled}
          className="flex h-8 w-full items-center gap-2 rounded-lg bg-sidebar-primary px-2.5 text-[13px] font-medium text-sidebar-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {isUploading ? (
            <LoaderCircle className="size-3.5 shrink-0 animate-spin" />
          ) : (
            <Plus className="size-3.5 shrink-0" />
          )}
          <span className="truncate">{isUploading ? "Uploading…" : "Upload"}</span>
        </button>

        <button
          type="button"
          onClick={onImport}
          disabled={uploadDisabled}
          className="flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-[13px] font-medium text-sidebar-foreground/80 transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Link2 className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate">Import URL</span>
        </button>
      </div>

      <div className="flex items-center justify-between px-3.5 pb-1.5 pt-2">
        <span className="text-[11.5px] font-medium text-muted-foreground">
          Library
        </span>
        {documents.length > 0 ? (
          <span className="font-mono text-[11px] tabular-nums text-muted-foreground/80">
            {documents.length}
          </span>
        ) : null}
      </div>

      <ScrollArea className="flex-1 px-2">
        {documents.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-4 pb-12 text-center">
            <div className="flex size-8 items-center justify-center rounded-lg bg-sidebar-accent/70 text-muted-foreground">
              <FileText className="size-4" />
            </div>
            <p className="text-[12.5px] leading-relaxed text-muted-foreground">
              No documents yet.
              <br />
              Upload a file or import a URL.
            </p>
          </div>
        ) : (
          <ul className="flex flex-col gap-0.5 pb-4">
            {documents.map((doc) => {
              const isActive = doc.documentId === activeDocumentId;
              const isDeleting = doc.documentId === deletingDocumentId;
              const isConfirming = confirmingId === doc.documentId;

              return (
                <li key={doc.documentId}>
                  <div
                    className={cn(
                      "group relative flex items-center gap-2 rounded-lg px-2.5 py-2 transition-colors",
                      isActive
                        ? "bg-sidebar-accent text-sidebar-accent-foreground"
                        : "text-sidebar-foreground/85 hover:bg-sidebar-accent/55 hover:text-sidebar-accent-foreground"
                    )}
                  >
                    <span
                      aria-hidden
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        statusTone[doc.status]
                      )}
                    />
                    <button
                      type="button"
                      onClick={() => onSelect(doc.documentId)}
                      onPointerEnter={() => onPrefetch?.(doc.documentId)}
                      onFocus={() => onPrefetch?.(doc.documentId)}
                      disabled={isActive}
                      aria-current={isActive ? "true" : undefined}
                      className="min-w-0 flex-1 text-left disabled:cursor-default"
                    >
                      <p
                        title={doc.fileName}
                        className={cn(
                          "truncate text-[13px] leading-[1.35]",
                          isActive ? "font-medium" : "font-normal"
                        )}
                      >
                        {doc.fileName}
                      </p>
                      <div className="mt-0.5 flex items-center justify-between gap-2 text-[11px] tabular-nums text-muted-foreground">
                        <span className="truncate">
                          {SOURCE_KIND_LABEL[sourceKindOf(doc)]} ·{" "}
                          {statusLabel[doc.status]}
                        </span>
                        {doc.status === "ready" && doc.chunksIndexed ? (
                          <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground/80">
                            {doc.chunksIndexed}c
                          </span>
                        ) : null}
                      </div>
                    </button>

                    {isConfirming ? (
                      <div className="flex shrink-0 items-center gap-0.5">
                        <button
                          type="button"
                          onClick={() => {
                            setConfirmingId(null);
                            onDelete(doc.documentId);
                          }}
                          disabled={isDeleting}
                          aria-label={`Confirm delete ${doc.fileName}`}
                          className="flex size-6 items-center justify-center rounded-md bg-destructive text-destructive-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
                        >
                          {isDeleting ? (
                            <LoaderCircle className="size-3 animate-spin" />
                          ) : (
                            <Check className="size-3" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmingId(null)}
                          disabled={isDeleting}
                          aria-label={`Cancel delete ${doc.fileName}`}
                          className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground"
                        >
                          <X className="size-3" />
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmingId(doc.documentId)}
                        disabled={isDeleting}
                        aria-label={`Delete ${doc.fileName}`}
                        className="absolute right-1.5 top-1/2 flex size-6 shrink-0 -translate-y-1/2 items-center justify-center rounded-md bg-sidebar/90 text-muted-foreground opacity-60 backdrop-blur-[2px] transition-[opacity,color,background-color] hover:bg-destructive/15 hover:text-destructive focus-visible:opacity-100 group-hover:opacity-100 sm:opacity-0 disabled:opacity-50"
                      >
                        {isDeleting ? (
                          <LoaderCircle className="size-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="size-3.5" />
                        )}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </ScrollArea>

      <div className="mt-auto shrink-0 border-t border-sidebar-border px-3 py-3">
        <p className="mb-2 px-0.5 text-[11px] tabular-nums text-muted-foreground">
          {isAuthenticated ? (
            <>
              Signed in · <span className="text-sidebar-foreground">Unlimited</span>
            </>
          ) : (
            <>
              Guest ·{" "}
              <span className="text-sidebar-foreground">
                {remainingChats ?? 0} of 3 chats left
              </span>
            </>
          )}
        </p>

        {isAuthenticated ? (
          <div className="flex items-center gap-2">
            <div
              title={userEmail ?? "Signed in"}
              className="flex min-w-0 flex-1 items-center gap-2"
            >
              <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-sidebar-accent text-[11px] font-medium text-sidebar-accent-foreground">
                {(userEmail ?? "U").slice(0, 1).toUpperCase()}
              </span>
              <span className="truncate text-[12.5px] text-sidebar-foreground">
                {userEmail ?? "Signed in"}
              </span>
            </div>
            <button
              type="button"
              onClick={onSignOut}
              aria-label="Sign out"
              title="Sign out"
              className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
            >
              <LogOut className="size-3.5" />
            </button>
          </div>
        ) : (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={onSignIn}
              className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg border border-sidebar-border bg-card/50 text-[12.5px] font-medium text-sidebar-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
            >
              <LogIn className="size-3.5" />
              Log in
            </button>
            <button
              type="button"
              onClick={onSignUp}
              className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg bg-sidebar-primary text-[12.5px] font-medium text-sidebar-primary-foreground transition-opacity hover:opacity-90"
            >
              Sign up
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}
