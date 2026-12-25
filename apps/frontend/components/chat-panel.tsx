"use client";

import type { RefObject } from "react";
import { FileText, Link2, LoaderCircle } from "lucide-react";

import { ChatComposer } from "@/components/chat-composer";
import { ChatMessage, type Message } from "@/components/chat-message";
import { PdfDropzone } from "@/components/pdf-dropzone";
import { ScrollArea } from "@/components/scroll-area";
import { type UploadPhase } from "@/hooks/use-document-lifecycle";
import { cn } from "@/lib/utils";
import {
  isPdfDocument,
  type Citation,
  type DocumentSummary,
} from "@/lib/workspace-types";

const STATUS_TEXT: Record<DocumentSummary["status"], string> = {
  queued: "Queued",
  indexing: "Indexing",
  ready: "Ready",
  failed: "Failed",
};

const SUPPORTED_FORMAT_BADGES = ["PDF", "DOCX", "TXT", "MD", "URL"];

type ChatPanelProps = {
  document: DocumentSummary | null;
  viewerPage: number;
  viewerChunk: number | null;
  messages: Message[];
  isChatEmpty: boolean;
  showStarters: boolean;
  prompt: string;
  isSending: boolean;
  isPreparing: boolean;
  uploadPhase: UploadPhase;
  uploadingFileName: string | null;
  uploadProgress: number;
  canSend: boolean;
  uploadDisabled: boolean;
  uploadAllowed: boolean;
  limitReached: boolean;
  isAuthenticated: boolean;
  messagesViewportRef: RefObject<HTMLDivElement | null>;
  onMessagesScroll: () => void;
  onFile: (file: File) => void;
  onInvalidFile: (message: string) => void;
  onUploadClick: () => void;
  onImportUrlClick: () => void;
  onSignInClick: () => void;
  onPromptChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  onRetryMessage: (prompt: string) => void;
  onCitationClick: (citation: Citation) => void;
};

/**
 * Primary chat workspace pane: dropzone wrapper, document status header,
 * empty onboarding card or message stream, and the bottom composer.
 */
export function ChatPanel({
  document,
  viewerPage,
  viewerChunk,
  messages,
  isChatEmpty,
  showStarters,
  prompt,
  isSending,
  isPreparing,
  uploadPhase,
  uploadingFileName,
  uploadProgress,
  canSend,
  uploadDisabled,
  uploadAllowed,
  limitReached,
  isAuthenticated,
  messagesViewportRef,
  onMessagesScroll,
  onFile,
  onInvalidFile,
  onUploadClick,
  onImportUrlClick,
  onSignInClick,
  onPromptChange,
  onSend,
  onStop,
  onRetryMessage,
  onCitationClick,
}: ChatPanelProps) {
  const documentReady = document?.status === "ready";
  const locationLabel = document
    ? isPdfDocument(document)
      ? ` · p. ${viewerPage}`
      : viewerChunk
        ? ` · chunk ${viewerChunk}`
        : ""
    : "";

  return (
    <PdfDropzone
      onFile={onFile}
      onInvalid={onInvalidFile}
      disabled={uploadDisabled}
      isUploading={isPreparing}
      uploadPhase={uploadPhase}
      uploadingFileName={uploadingFileName}
      progress={uploadProgress}
      className="flex h-full min-h-0 w-full min-w-0 flex-col"
    >
      <div className="flex h-[52px] shrink-0 items-center justify-between gap-3 border-b border-border bg-card px-5">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            aria-hidden
            className={cn(
              "size-2 shrink-0 rounded-full",
              document?.status === "ready"
                ? "bg-emerald-500"
                : document?.status === "failed"
                  ? "bg-destructive"
                  : document
                    ? "animate-pulse bg-amber-500"
                    : "bg-muted-foreground/40"
            )}
          />
          <span
            title={document?.fileName ?? "Workspace"}
            className="min-w-0 truncate text-[13.5px] font-semibold tracking-tight text-foreground"
          >
            {document ? document.fileName : "Workspace"}
          </span>
        </div>
        <span
          className={cn(
            "shrink-0 border px-2 py-0.5 font-mono text-[10px] font-medium uppercase tracking-[0.08em] tabular-nums",
            document?.status === "failed" || document?.stalled
              ? "border-destructive/30 bg-destructive/10 text-destructive"
              : "border-border bg-secondary text-muted-foreground"
          )}
        >
          {document
            ? document.stalled
              ? "Stalled"
              : `${STATUS_TEXT[document.status]}${
                  document.chunksIndexed
                    ? ` · ${document.chunksIndexed} chunks`
                    : ""
                }${locationLabel}`
            : "Idle"}
        </span>
      </div>

      <ScrollArea
        viewportRef={messagesViewportRef}
        onScroll={onMessagesScroll}
        className="flex-1"
      >
        {isChatEmpty ? (
          <div className="flex h-full items-center justify-center px-6 py-10">
            <div className="flex w-full max-w-[420px] flex-col border border-border bg-card">
              <div className="flex flex-col gap-4 p-6">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex size-9 items-center justify-center border border-primary/25 bg-accent text-accent-foreground">
                    <FileText className="size-4" />
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    {SUPPORTED_FORMAT_BADGES.map((fmt) => (
                      <span
                        key={fmt}
                        className="border border-border bg-secondary px-1.5 py-0.5 font-mono text-[10px] font-medium tracking-[0.06em] text-muted-foreground"
                      >
                        {fmt}
                      </span>
                    ))}
                  </div>
                </div>
                <div className="flex flex-col gap-1.5">
                  <h1 className="text-[16px] font-semibold tracking-tight text-foreground">
                    Start with a document
                  </h1>
                  <p className="text-[12px] leading-5 text-muted-foreground">
                    Drop a file anywhere in this pane or import a web page.
                    Every answer links straight to its source page and chunk.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={onUploadClick}
                    disabled={uploadDisabled}
                    className="inline-flex h-8 w-fit items-center gap-2 bg-primary px-3.5 text-[12px] font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {isPreparing ? (
                      <LoaderCircle className="size-3.5 animate-spin" />
                    ) : (
                      <FileText className="size-3.5" />
                    )}
                    Choose document
                  </button>
                  <button
                    type="button"
                    onClick={onImportUrlClick}
                    disabled={uploadDisabled}
                    className="inline-flex h-8 w-fit items-center gap-2 border border-border bg-background px-3.5 text-[12px] font-medium text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Link2 className="size-3.5" />
                    Import URL
                  </button>
                </div>
                {!uploadAllowed && !isAuthenticated ? (
                  <p className="text-[12px] leading-5 text-muted-foreground">
                    Guest upload already used.{" "}
                    <button
                      type="button"
                      onClick={onSignInClick}
                      className="font-medium text-primary underline underline-offset-4"
                    >
                      Log in
                    </button>{" "}
                    to add another file.
                  </p>
                ) : null}
              </div>

              <div className="grid grid-cols-2 border-t border-border bg-background/60 font-mono text-[10px] uppercase tracking-[0.06em] text-muted-foreground">
                <div className="border-r border-border px-4 py-2.5">
                  1. Load source
                </div>
                <div className="px-4 py-2.5">2. Verify by page</div>
              </div>
            </div>
          </div>
        ) : (
          <div className="mx-auto flex w-full max-w-[720px] flex-col gap-7 px-6 py-6">
            {messages.map((message) => (
              <ChatMessage
                key={message.id}
                message={message}
                documentFileName={document?.fileName ?? null}
                onRetry={onRetryMessage}
                onCitationClick={onCitationClick}
              />
            ))}
          </div>
        )}
      </ScrollArea>

      <ChatComposer
        prompt={prompt}
        onPromptChange={onPromptChange}
        onSend={onSend}
        onStop={onStop}
        onUploadClick={onUploadClick}
        documentFileName={document?.fileName ?? null}
        hasDocument={Boolean(document)}
        documentReady={documentReady}
        isSending={isSending}
        isPreparing={isPreparing}
        canSend={canSend}
        uploadDisabled={uploadDisabled}
        limitReached={limitReached}
        isAuthenticated={isAuthenticated}
        showStarters={showStarters}
      />
    </PdfDropzone>
  );
}
