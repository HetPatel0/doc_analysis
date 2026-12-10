"use client";

import { ArrowUp, LoaderCircle, Paperclip, Square } from "lucide-react";

import { Textarea } from "@/components/ui/textarea";

const STARTER_PROMPTS = [
  "Summarize this document",
  "List the key action items",
  "Explain the main argument",
];

type ChatComposerProps = {
  prompt: string;
  onPromptChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  onUploadClick: () => void;
  documentFileName: string | null;
  hasDocument: boolean;
  documentReady: boolean;
  isSending: boolean;
  isPreparing: boolean;
  canSend: boolean;
  uploadDisabled: boolean;
  limitReached: boolean;
  isAuthenticated: boolean;
  showStarters: boolean;
};

/**
 * Bottom chat input bar with starter prompt chips, attachment trigger,
 * streaming stop control, and keyboard submit handling.
 */
export function ChatComposer({
  prompt,
  onPromptChange,
  onSend,
  onStop,
  onUploadClick,
  documentFileName,
  hasDocument,
  documentReady,
  isSending,
  isPreparing,
  canSend,
  uploadDisabled,
  limitReached,
  isAuthenticated,
  showStarters,
}: ChatComposerProps) {
  const composerHint =
    limitReached && !isAuthenticated
      ? "Guest limit reached — log in to continue"
      : documentReady
        ? isSending
          ? "Streaming response…"
          : "Enter to send · Shift + Enter for a new line"
        : hasDocument
          ? "Indexing in progress — questions unlock when ready"
          : "PDF, DOCX, TXT, MD · Guest: 1 file, 3 chats";

  return (
    <div className="shrink-0 border-t border-border bg-background px-5 pb-4 pt-3">
      <div className="mx-auto w-full max-w-[720px]">
        {showStarters ? (
          <div className="mb-2.5 flex flex-wrap gap-1.5">
            {STARTER_PROMPTS.map((item) => (
              <button
                key={item}
                type="button"
                onClick={() => onPromptChange(item)}
                className="border border-border bg-card px-2.5 py-1 text-left text-[12px] font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
              >
                {item}
              </button>
            ))}
          </div>
        ) : null}

        <div className="border border-input bg-card transition-colors focus-within:border-primary">
          <Textarea
            value={prompt}
            onChange={(event) => onPromptChange(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                if (canSend) {
                  onSend();
                }
              }
            }}
            placeholder={
              documentReady
                ? "Ask a question grounded in this document…"
                : hasDocument
                  ? "Wait until indexing finishes…"
                  : "Add a document to enable chat"
            }
            disabled={
              !documentReady || isSending || (limitReached && !isAuthenticated)
            }
            className="max-h-40 min-h-[52px] resize-none border-0 bg-transparent px-3.5 py-3 text-[13.5px] leading-6 focus-visible:ring-0"
          />

          <div className="flex items-center gap-2 border-t border-border/70 px-3 py-2">
            <button
              type="button"
              onClick={onUploadClick}
              disabled={uploadDisabled}
              aria-label={hasDocument ? "Replace document" : "Upload document"}
              className="flex size-7 shrink-0 items-center justify-center text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
            >
              {isPreparing ? (
                <LoaderCircle className="size-3.5 animate-spin" />
              ) : (
                <Paperclip className="size-3.5" />
              )}
            </button>

            <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-muted-foreground">
              {documentFileName ?? "No document loaded"}
            </span>

            <button
              type="button"
              onClick={isSending ? onStop : onSend}
              disabled={!isSending && !canSend}
              aria-label={isSending ? "Stop generating" : "Send message"}
              className="flex size-8 shrink-0 items-center justify-center bg-primary text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-30"
            >
              {isSending ? (
                <Square className="size-3" />
              ) : (
                <ArrowUp className="size-4" />
              )}
            </button>
          </div>
        </div>

        <p className="mt-1.5 px-0.5 font-mono text-[10px] uppercase leading-4 tracking-[0.06em] text-muted-foreground">
          {composerHint}
        </p>
      </div>
    </div>
  );
}
