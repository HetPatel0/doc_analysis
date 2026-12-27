"use client";

import type { RefObject } from "react";
import { FileText, Link2, LoaderCircle } from "lucide-react";

import { ChatComposer } from "@/components/chat-composer";
import { ChatMessage, type Message } from "@/components/chat-message";
import { PdfDropzone } from "@/components/pdf-dropzone";
import { ScrollArea } from "@/components/scroll-area";
import type { PassageSelection } from "@/components/selection-toolbar";
import { type UploadPhase } from "@/hooks/use-document-lifecycle";
import { cn } from "@/lib/utils";
import {
  isPdfDocument,
  type AnswerMode,
  type Citation,
  type DocumentSummary,
} from "@/lib/workspace-types";

const STATUS_TEXT: Record<DocumentSummary["status"], string> = {
  queued: "Queued",
  indexing: "Indexing",
  ready: "Ready",
  failed: "Failed",
};

type ChatPanelProps = {
  document: DocumentSummary | null;
  viewerPage: number;
  viewerChunk: number | null;
  messages: Message[];
  isChatEmpty: boolean;
  showStarters: boolean;
  prompt: string;
  mode?: AnswerMode;
  onModeChange?: (mode: AnswerMode) => void;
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
  onFollowupClick?: (question: string) => void;
  onCitationClick: (citation: Citation) => void;
  quotedPassage?: PassageSelection | null;
  onClearQuotedPassage?: () => void;
  composerTextareaRef?: RefObject<HTMLTextAreaElement | null>;
};

/**
 * Primary chat workspace pane: dropzone wrapper, quiet document header,
 * open welcome state or message stream, and floating bottom composer.
 */
export function ChatPanel({
  document,
  viewerPage,
  viewerChunk,
  messages,
  isChatEmpty,
  showStarters,
  prompt,
  mode = "balanced",
  onModeChange,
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
  onFollowupClick,
  onCitationClick,
  quotedPassage = null,
  onClearQuotedPassage,
  composerTextareaRef,
}: ChatPanelProps) {
  const documentReady = document?.status === "ready";
  const latestAssistantIndex = (() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === "assistant") {
        return i;
      }
    }
    return -1;
  })();
  const followupDisabled =
    !documentReady || isSending || (limitReached && !isAuthenticated);
  const showLocation =
    document && document.status !== "failed" && !document.stalled;
  const locationLabel = showLocation
    ? isPdfDocument(document)
      ? ` · p. ${viewerPage}`
      : viewerChunk
        ? ` · chunk ${viewerChunk}`
        : ""
    : "";

  const statusSummary = document
    ? document.stalled
      ? "Stalled"
      : `${STATUS_TEXT[document.status]}${
          document.chunksIndexed ? ` · ${document.chunksIndexed} chunks` : ""
        }${locationLabel}`
    : "Idle";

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
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border/80 bg-background px-5">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            aria-hidden
            className={cn(
              "size-2 shrink-0 rounded-full",
              document?.status === "ready"
                ? "bg-emerald-500"
                : document?.status === "failed" || document?.stalled
                  ? "bg-destructive"
                  : document
                    ? "animate-pulse bg-amber-500"
                    : "bg-muted-foreground/35"
            )}
          />
          <span
            title={document?.fileName ?? "Workspace"}
            className="min-w-0 truncate text-[13.5px] font-medium tracking-tight text-foreground"
          >
            {document ? document.fileName : "Workspace"}
          </span>
        </div>

        <span
          className={cn(
            "shrink-0 rounded-full px-2.5 py-0.5 text-[11.5px] font-medium tabular-nums",
            document?.status === "failed" || document?.stalled
              ? "bg-destructive/10 text-destructive"
              : "bg-secondary/80 text-muted-foreground"
          )}
        >
          {statusSummary}
        </span>
      </header>

      <ScrollArea
        viewportRef={messagesViewportRef}
        onScroll={onMessagesScroll}
        className="flex-1"
      >
        {isChatEmpty ? (
          <div className="flex h-full items-center justify-center px-6 py-10">
            <div className="flex w-full max-w-[420px] flex-col items-center text-center">
              <div className="mb-5 flex size-12 items-center justify-center rounded-2xl border border-border bg-card text-foreground shadow-composer">
                <FileText className="size-5" strokeWidth={1.75} />
              </div>

              <h1 className="text-[20px] font-semibold tracking-tight text-foreground">
                Start with a document
              </h1>
              <p className="mt-2 max-w-[380px] text-balance text-[13.5px] leading-relaxed text-muted-foreground">
                Drop a file anywhere here or import a web page. Every answer
                links straight back to its source page and excerpt.
              </p>

              <div className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
                <button
                  type="button"
                  onClick={onUploadClick}
                  disabled={uploadDisabled}
                  className="inline-flex h-9 items-center gap-2 rounded-lg bg-primary px-4 text-[13px] font-medium text-primary-foreground transition-[opacity,transform] hover:opacity-90 active:scale-[0.985] disabled:cursor-not-allowed disabled:opacity-40"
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
                  className="inline-flex h-9 items-center gap-2 rounded-lg border border-border-strong bg-card px-4 text-[13px] font-medium text-foreground transition-colors hover:bg-secondary disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Link2 className="size-3.5 text-muted-foreground" />
                  Import URL
                </button>
              </div>

              <p className="mt-5 text-[12px] text-muted-foreground/80">
                Supports PDF, DOCX, TXT, Markdown, and web pages
              </p>

              {!uploadAllowed && !isAuthenticated ? (
                <p className="mt-3 text-[12.5px] leading-5 text-muted-foreground">
                  Guest upload already used.{" "}
                  <button
                    type="button"
                    onClick={onSignInClick}
                    className="font-medium text-foreground underline decoration-border-strong underline-offset-4 hover:decoration-foreground"
                  >
                    Log in
                  </button>{" "}
                  to add another file.
                </p>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="mx-auto flex w-full max-w-[740px] flex-col gap-6 px-6 pb-8 pt-6">
            {messages.map((message, index) => (
              <ChatMessage
                key={message.id}
                message={message}
                documentFileName={document?.fileName ?? null}
                onRetry={onRetryMessage}
                onCitationClick={onCitationClick}
                isLatestAssistant={index === latestAssistantIndex}
                onFollowupClick={onFollowupClick}
                followupDisabled={followupDisabled}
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
        documentStatus={document?.status ?? null}
        documentStalled={Boolean(document?.stalled)}
        isSending={isSending}
        isPreparing={isPreparing}
        canSend={canSend}
        uploadDisabled={uploadDisabled}
        limitReached={limitReached}
        isAuthenticated={isAuthenticated}
        showStarters={showStarters}
        suggestedQuestions={document?.suggestedQuestions}
        mode={mode}
        onModeChange={onModeChange}
        quotedPassage={quotedPassage}
        onClearQuotedPassage={onClearQuotedPassage}
        textareaRef={composerTextareaRef}
      />
    </PdfDropzone>
  );
}
