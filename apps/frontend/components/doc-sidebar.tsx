"use client";

import { useState } from "react";
import {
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
  UserPlus,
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
  queued: "bg-slate-400",
  indexing: "bg-amber-400",
  ready: "bg-emerald-400",
  failed: "bg-red-400",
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
    <aside className="hidden h-full w-[264px] shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground xl:flex">
      <div className="flex h-[52px] shrink-0 items-center justify-between gap-2 border-b border-sidebar-border px-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex size-6 shrink-0 items-center justify-center bg-sidebar-primary font-mono text-[10px] font-semibold text-sidebar-primary-foreground">
            B
          </div>
          <span className="truncate text-[13.5px] font-semibold tracking-tight text-white">
            Bookify
          </span>
        </div>
        <button
          type="button"
          onClick={onUpload}
          disabled={uploadDisabled}
          className="inline-flex h-7 shrink-0 items-center gap-1 bg-sidebar-primary px-2.5 text-[12px] font-medium text-sidebar-primary-foreground transition-colors hover:bg-sidebar-primary/90 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {isUploading ? (
            <LoaderCircle className="size-3.5 animate-spin" />
          ) : (
            <Plus className="size-3.5" />
          )}
          <span>{isUploading ? "Adding…" : "Upload"}</span>
        </button>
      </div>

      <div className="border-b border-sidebar-border px-3 py-2.5">
        <button
          type="button"
          onClick={onImport}
          disabled={uploadDisabled}
          className="flex h-8 w-full items-center justify-center gap-2 border border-sidebar-border bg-white/[0.03] px-2.5 text-[12px] font-medium text-sidebar-foreground/90 transition-colors hover:bg-white/[0.08] hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Link2 className="size-3.5 shrink-0" />
          <span className="truncate">Import URL</span>
        </button>
      </div>

      <div className="flex items-center justify-between px-4 pb-2 pt-3.5">
        <span className="font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-slate-400">
          Library
        </span>
        <span className="font-mono text-[10px] tabular-nums text-slate-400">
          {String(documents.length).padStart(2, "0")}
        </span>
      </div>

      <ScrollArea className="flex-1">
        {documents.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-5 pb-10 text-center">
            <FileText className="size-4 text-slate-400" />
            <p className="text-[12px] leading-5 text-slate-300">
              No documents yet.
              <br />
              Upload a PDF or import a URL to begin.
            </p>
          </div>
        ) : (
          <ul className="flex flex-col pb-4">
            {documents.map((doc) => {
              const isActive = doc.documentId === activeDocumentId;
              const isDeleting = doc.documentId === deletingDocumentId;
              const isConfirming = confirmingId === doc.documentId;

              return (
                <li key={doc.documentId} className="border-b border-sidebar-border/60">
                  <div
                    className={cn(
                      "group relative flex items-start gap-2.5 border-l-2 px-3.5 py-2.5 transition-colors",
                      isActive
                        ? "border-l-sidebar-primary bg-sidebar-accent text-sidebar-accent-foreground"
                        : "border-l-transparent text-sidebar-foreground/85 hover:bg-white/[0.05] hover:text-white"
                    )}
                  >
                    <span
                      aria-hidden
                      className={cn(
                        "mt-[6px] size-1.5 shrink-0 rounded-full",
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
                          "truncate text-[12px] leading-5",
                          isActive ? "font-semibold" : "font-medium"
                        )}
                      >
                        {doc.fileName}
                      </p>
                      <div
                        className={cn(
                          "mt-0.5 flex items-center justify-between gap-2 font-mono text-[10px] uppercase tracking-[0.06em] tabular-nums",
                          isActive
                            ? "text-sidebar-accent-foreground/70"
                            : "text-slate-400"
                        )}
                      >
                        <span>
                          {SOURCE_KIND_LABEL[sourceKindOf(doc)]} ·{" "}
                          {statusLabel[doc.status]}
                        </span>
                        {doc.status === "ready" && doc.chunksIndexed ? (
                          <span>{doc.chunksIndexed}c</span>
                        ) : null}
                      </div>
                    </button>
                    {isConfirming ? (
                      <div className="mt-0.5 flex shrink-0 items-center gap-0.5">
                        <button
                          type="button"
                          onClick={() => {
                            setConfirmingId(null);
                            onDelete(doc.documentId);
                          }}
                          disabled={isDeleting}
                          aria-label={`Confirm delete ${doc.fileName}`}
                          className="flex size-6 items-center justify-center bg-destructive text-destructive-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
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
                          className={cn(
                            "flex size-6 items-center justify-center transition-colors",
                            isActive
                              ? "text-sidebar-accent-foreground/70 hover:text-sidebar-accent-foreground"
                              : "text-slate-400 hover:text-white"
                          )}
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
                        className={cn(
                          "mt-0.5 flex size-6 shrink-0 items-center justify-center opacity-50 transition-[opacity,color] focus-visible:opacity-100 group-hover:opacity-100 sm:opacity-0 disabled:opacity-50",
                          isActive
                            ? "text-sidebar-accent-foreground/60 hover:text-destructive"
                            : "text-slate-400 hover:text-red-400"
                        )}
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

      <div className="mt-auto shrink-0 border-t border-sidebar-border px-4 py-3.5">
        <p className="font-mono text-[10px] uppercase tracking-[0.1em] text-slate-400">
          {isAuthenticated ? (
            <>
              Signed in · <span className="text-slate-200">Unlimited</span>
            </>
          ) : (
            <>
              Guest ·{" "}
              <span className="tabular-nums text-slate-200">
                {remainingChats ?? 0}/3 chats left
              </span>
            </>
          )}
        </p>

        {isAuthenticated ? (
          <div className="mt-2.5 flex items-center gap-1.5">
            <div
              title={userEmail ?? "Signed in"}
              className="flex min-w-0 flex-1 items-center gap-2 py-0.5"
            >
              <span className="flex size-6 shrink-0 items-center justify-center bg-sidebar-primary font-mono text-[10px] font-semibold text-sidebar-primary-foreground">
                {(userEmail ?? "U").slice(0, 1).toUpperCase()}
              </span>
              <span className="truncate text-[12px] text-slate-200">
                {userEmail ?? "Signed in"}
              </span>
            </div>
            <button
              type="button"
              onClick={onToggleTheme}
              aria-label="Toggle theme"
              className="flex size-7 shrink-0 items-center justify-center border border-sidebar-border text-slate-300 transition-colors hover:bg-white/[0.08] hover:text-white"
            >
              {theme === "dark" ? (
                <Sun className="size-3.5" />
              ) : (
                <Moon className="size-3.5" />
              )}
            </button>
            <button
              type="button"
              onClick={onSignOut}
              aria-label="Sign out"
              className="flex size-7 shrink-0 items-center justify-center border border-sidebar-border text-slate-300 transition-colors hover:bg-white/[0.08] hover:text-white"
            >
              <LogOut className="size-3.5" />
            </button>
          </div>
        ) : (
          <div className="mt-2.5 flex items-center gap-1.5">
            <button
              type="button"
              onClick={onSignIn}
              className="inline-flex h-7 flex-1 items-center justify-center gap-1.5 border border-sidebar-border bg-white/[0.04] text-[12px] font-medium text-slate-100 transition-colors hover:bg-white/[0.1]"
            >
              <LogIn className="size-3.5" />
              Log in
            </button>
            <button
              type="button"
              onClick={onSignUp}
              className="inline-flex h-7 flex-1 items-center justify-center gap-1.5 bg-sidebar-primary text-[12px] font-medium text-sidebar-primary-foreground transition-colors hover:bg-sidebar-primary/90"
            >
              <UserPlus className="size-3.5" />
              Sign up
            </button>
            <button
              type="button"
              onClick={onToggleTheme}
              aria-label="Toggle theme"
              className="flex size-7 shrink-0 items-center justify-center border border-sidebar-border text-slate-300 transition-colors hover:bg-white/[0.08] hover:text-white"
            >
              {theme === "dark" ? (
                <Sun className="size-3.5" />
              ) : (
                <Moon className="size-3.5" />
              )}
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}
