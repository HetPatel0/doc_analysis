"use client";

import type { RefObject } from "react";
import { ArrowUp, FileText, LoaderCircle, Paperclip, Square, X } from "lucide-react";

import {
  formatSelectionCoordinate,
  type PassageSelection,
} from "@/components/selection-toolbar";
import { Textarea } from "@/components/ui/textarea";
import {
  ANSWER_MODES,
  type AnswerMode,
  type DocumentSummary,
} from "@/lib/workspace-types";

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
  documentStatus?: DocumentSummary["status"] | null;
  documentStalled?: boolean;
  isSending: boolean;
  isPreparing: boolean;
  canSend: boolean;
  uploadDisabled: boolean;
  limitReached: boolean;
  isAuthenticated: boolean;
  showStarters: boolean;
  suggestedQuestions?: string[];
  mode?: AnswerMode;
  onModeChange?: (mode: AnswerMode) => void;
  quotedPassage?: PassageSelection | null;
  onClearQuotedPassage?: () => void;
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
};

/**
 * Floating bottom composer modeled after modern human-interface AI workspaces:
 * soft rounded container, subtle elevation, borderless footer toolbar, and a
 * circular primary action button.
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
  documentStatus = null,
  documentStalled = false,
  isSending,
  isPreparing,
  canSend,
  uploadDisabled,
  limitReached,
  isAuthenticated,
  showStarters,
  suggestedQuestions,
  mode = "balanced",
  onModeChange,
  quotedPassage = null,
  onClearQuotedPassage,
  textareaRef,
}: ChatComposerProps) {
  const starterPrompts =
    suggestedQuestions && suggestedQuestions.length > 0
      ? suggestedQuestions
      : STARTER_PROMPTS;
  const quoteCoord = quotedPassage
    ? formatSelectionCoordinate(quotedPassage)
    : null;
  const composerHint =
    limitReached && !isAuthenticated
      ? "Guest limit reached — log in to continue"
      : documentReady
        ? isSending
          ? "Streaming response…"
          : "Enter to send · Shift+Enter for a new line"
        : documentStatus === "failed"
          ? "Indexing failed — use Retry indexing to try again"
          : documentStalled
            ? "Indexing stopped making progress — retry to unlock chat"
            : hasDocument
              ? "Indexing in progress — questions unlock when ready"
              : "PDF, DOCX, TXT, MD · Guest: 1 file, 3 chats";

  return (
    <div className="shrink-0 bg-gradient-to-t from-background via-background to-background/0 px-5 pb-3.5 pt-2">
      <div className="mx-auto w-full max-w-[740px]">
        {showStarters ? (
          <div className="mb-2.5 flex flex-wrap gap-1.5" data-starter-prompts>
            {starterPrompts.map((item) => (
              <button
                key={item}
                type="button"
                onClick={() => onPromptChange(item)}
                className="rounded-full border border-border bg-card px-3 py-1.5 text-left text-[12.5px] font-medium text-muted-foreground transition-colors hover:border-border-strong hover:bg-secondary hover:text-foreground"
              >
                {item}
              </button>
            ))}
          </div>
        ) : null}

        <div
          className={
            documentReady
              ? "rounded-2xl border border-border-strong bg-card shadow-composer transition-[border-color,box-shadow] duration-150 focus-within:border-foreground/25 focus-within:ring-2 focus-within:ring-ring/20"
              : "rounded-2xl border border-border bg-card/70 transition-colors"
          }
        >
          {quotedPassage ? (
            <div
              data-quoted-passage
              className="mx-2.5 mt-2.5 flex items-start gap-2.5 rounded-xl border border-border bg-secondary/60 px-3 py-2"
            >
              <div
                aria-hidden
                className="mt-0.5 h-8 w-0.5 shrink-0 rounded-full bg-evidence"
              />
              <div className="min-w-0 flex-1">
                <div className="mb-0.5 flex items-center gap-1.5">
                  <span className="text-[11px] font-medium text-muted-foreground">
                    Selected passage
                  </span>
                  {quoteCoord ? (
                    <span className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-[10px] leading-none tabular-nums text-muted-foreground">
                      {quoteCoord}
                    </span>
                  ) : null}
                  {quotedPassage.truncated ? (
                    <span className="rounded bg-background/80 px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground">
                      Trimmed to 2,000 chars
                    </span>
                  ) : null}
                </div>
                <p className="line-clamp-2 text-[12px] leading-relaxed text-foreground/85">
                  {quotedPassage.truncated
                    ? `${quotedPassage.text}…`
                    : quotedPassage.text}
                </p>
              </div>
              {onClearQuotedPassage ? (
                <button
                  type="button"
                  onClick={onClearQuotedPassage}
                  aria-label="Remove quoted passage"
                  title="Remove quoted passage"
                  className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-background hover:text-foreground"
                >
                  <X className="size-3.5" />
                </button>
              ) : null}
            </div>
          ) : null}

          <Textarea
            ref={textareaRef}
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
                ? quotedPassage
                  ? "Ask a question about this passage…"
                  : "Ask a question grounded in this document…"
                : documentStatus === "failed"
                  ? "Indexing failed — retry in the document panel"
                  : documentStalled
                    ? "Indexing stalled — retry in the document panel"
                    : hasDocument
                      ? "Wait until indexing finishes…"
                      : "Add a document to enable chat"
            }
            disabled={
              !documentReady || isSending || (limitReached && !isAuthenticated)
            }
            className="max-h-40 min-h-[48px] resize-none border-0 bg-transparent px-4 pb-1 pt-3 text-[14px] leading-relaxed focus-visible:ring-0"
          />

          <div className="flex items-center justify-between gap-2 px-2.5 pb-2.5 pt-1">
            <div className="flex min-w-0 items-center gap-1.5">
              <button
                type="button"
                onClick={onUploadClick}
                disabled={uploadDisabled}
                aria-label={hasDocument ? "Replace document" : "Upload document"}
                title={hasDocument ? "Replace document" : "Upload document"}
                className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
              >
                {isPreparing ? (
                  <LoaderCircle className="size-3.5 animate-spin" />
                ) : (
                  <Paperclip className="size-3.5" />
                )}
              </button>

              {documentFileName ? (
                <span className="inline-flex min-w-0 max-w-[240px] items-center gap-1.5 rounded-full bg-secondary/80 px-2.5 py-1 text-[11.5px] font-medium text-muted-foreground">
                  <FileText className="size-3 shrink-0" />
                  <span className="truncate">{documentFileName}</span>
                </span>
              ) : (
                <span className="truncate px-1 text-[12px] text-muted-foreground/80">
                  No document loaded
                </span>
              )}

              {onModeChange ? (
                <select
                  aria-label="Answer mode"
                  title={
                    ANSWER_MODES.find((item) => item.id === mode)?.description
                  }
                  value={mode}
                  onChange={(event) =>
                    onModeChange(event.target.value as AnswerMode)
                  }
                  className="h-6 shrink-0 cursor-pointer rounded-full border border-border bg-background/80 px-2 text-[11.5px] font-medium text-muted-foreground outline-none transition-colors hover:border-border-strong hover:text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/20"
                >
                  {ANSWER_MODES.map((item) => (
                    <option
                      key={item.id}
                      value={item.id}
                      title={item.description}
                      className="bg-card text-foreground"
                    >
                      {item.label}
                    </option>
                  ))}
                </select>
              ) : null}
            </div>

            <button
              type="button"
              onClick={isSending ? onStop : onSend}
              disabled={!isSending && !canSend}
              aria-label={isSending ? "Stop generating" : "Send message"}
              className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground transition-[opacity,transform] hover:opacity-90 active:scale-95 disabled:cursor-not-allowed disabled:opacity-25"
            >
              {isSending ? (
                <Square className="size-3 fill-current" />
              ) : (
                <ArrowUp className="size-4" strokeWidth={2.25} />
              )}
            </button>
          </div>
        </div>

        <p className="mt-2 text-center text-[11px] text-muted-foreground/75">
          {composerHint}
        </p>
      </div>
    </div>
  );
}
