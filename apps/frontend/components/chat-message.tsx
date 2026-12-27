"use client";

import { useMemo, useState, type ComponentProps } from "react";
import { Check, Copy, RotateCcw } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

import { CitationChip } from "@/components/citation-chip";
import { splitSourceFooter } from "@/lib/citations";
import { cn } from "@/lib/utils";
import type { Citation } from "@/lib/workspace-types";

export type Message = {
  id: string;
  role: "user" | "assistant";
  content: string;
  streaming?: boolean;
  error?: boolean;
  retryPrompt?: string;
  citations?: Citation[];
  followups?: string[];
};

type ChatMessageProps = {
  message: Message;
  documentFileName?: string | null;
  onRetry?: (prompt: string) => void;
  onCitationClick?: (citation: Citation) => void;
  isLatestAssistant?: boolean;
  onFollowupClick?: (question: string) => void;
  followupDisabled?: boolean;
};

type MarkdownNode = {
  type: string;
  value?: string;
  url?: string;
  children?: MarkdownNode[];
};

const CITATION_TOKEN =
  /\[(?:source:\s*)?(?:p\.\s*(\d+)(?:,\s*chunk\s*(\d+))?|chunk\s*(\d+))\]/gi;

function citationNodes(value: string): MarkdownNode[] {
  const nodes: MarkdownNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null = null;

  CITATION_TOKEN.lastIndex = 0;
  while ((match = CITATION_TOKEN.exec(value))) {
    if (match.index > lastIndex) {
      const before = value.slice(lastIndex, match.index);
      // Tighten space between a word and its inline citation chip.
      nodes.push({ type: "text", value: before.replace(/[ \t]+$/, "") });
    }

    const page = match[1] ? Number.parseInt(match[1], 10) : null;
    const chunk = match[2]
      ? Number.parseInt(match[2], 10)
      : match[3]
        ? Number.parseInt(match[3], 10)
        : null;
    const label = page ? `p. ${page}` : `chunk ${chunk}`;

    nodes.push({
      type: "link",
      url: page
        ? chunk
          ? `#doc-page-${page}-chunk-${chunk}`
          : `#doc-page-${page}`
        : `#doc-chunk-${chunk}`,
      children: [{ type: "text", value: label }],
    });
    lastIndex = match.index + match[0].length;
  }

  if (nodes.length === 0) {
    return [];
  }

  if (lastIndex < value.length) {
    nodes.push({ type: "text", value: value.slice(lastIndex) });
  }

  return nodes;
}

/** Turn inline `[p. 3]` / `[Source: p. 3, chunk 2]` mentions into page links. */
function remarkCitationLinks() {
  return (tree: unknown) => {
    const root = tree as MarkdownNode;

    function walk(node: MarkdownNode, insideLink = false) {
      if (!node.children) {
        return;
      }

      const nested =
        insideLink || node.type === "link" || node.type === "linkReference";

      node.children = node.children.flatMap((child) => {
        if (!nested && child.type === "text" && child.value) {
          const replacement = citationNodes(child.value);
          if (replacement.length > 0) {
            return replacement;
          }
        }

        walk(child, nested);
        return [child];
      });
    }

    walk(root);
  };
}

function pageLabel(citation: Citation) {
  return citation.page ? `p. ${citation.page}` : citation.label;
}

function citationKey(citation: Citation, index: number) {
  return `${citation.label}-${citation.page ?? "none"}-${citation.chunk ?? "none"}-${index}`;
}

function matchCitation(
  citations: Citation[],
  page: number | null,
  chunk: number | null
): Citation | undefined {
  return (
    citations.find(
      (item) =>
        (page !== null ? item.page === page : true) &&
        (chunk !== null ? item.chunk === chunk : true) &&
        Boolean(item.snippet)
    ) ??
    (page !== null
      ? citations.find((item) => item.page === page && Boolean(item.snippet))
      : undefined) ??
    citations.find(
      (item) =>
        (page !== null ? item.page === page : true) &&
        (chunk !== null ? item.chunk === chunk : true)
    ) ??
    (page !== null ? citations.find((item) => item.page === page) : undefined)
  );
}

export function ChatMessage({
  message,
  documentFileName,
  onRetry,
  onCitationClick,
  isLatestAssistant = false,
  onFollowupClick,
  followupDisabled = false,
}: ChatMessageProps) {
  const [copied, setCopied] = useState(false);

  const parsed = useMemo(
    () => splitSourceFooter(message.content),
    [message.content]
  );
  const citations = message.citations?.length
    ? message.citations
    : parsed.citations;
  const body =
    citations.length > 0 && parsed.citations.length > 0
      ? parsed.body
      : message.content;

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(body);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable; no-op.
    }
  }

  const canRetry =
    message.role === "assistant" &&
    message.error &&
    Boolean(message.retryPrompt) &&
    Boolean(onRetry);

  function CitationAnchor({ href, children }: ComponentProps<"a">) {
    const pageMatch = href?.match(/^#doc-page-(\d+)(?:-chunk-(\d+))?$/);
    const chunkMatch = href?.match(/^#doc-chunk-(\d+)$/);
    const page = pageMatch ? Number.parseInt(pageMatch[1], 10) : null;
    const chunk = pageMatch?.[2]
      ? Number.parseInt(pageMatch[2], 10)
      : chunkMatch
        ? Number.parseInt(chunkMatch[1], 10)
        : null;

    if ((page || chunk) && onCitationClick) {
      const matched = matchCitation(citations, page, chunk);
      const citation: Citation = {
        label: matched?.label ?? (page ? `p. ${page}` : `chunk ${chunk}`),
        page: page ?? matched?.page ?? null,
        chunk: chunk ?? matched?.chunk ?? null,
        ...(matched?.snippet ? { snippet: matched.snippet } : {}),
        ...(matched?.source_document_id
          ? { source_document_id: matched.source_document_id }
          : {}),
      };

      return (
        <CitationChip
          citation={citation}
          label={page ? `p. ${page}` : `chunk ${chunk}`}
          documentFileName={documentFileName}
          onClick={onCitationClick}
          className="ml-1 mr-[1px] align-[1px]"
        />
      );
    }

    return (
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        className="text-evidence underline decoration-evidence/40 underline-offset-4 hover:decoration-evidence"
      >
        {children}
      </a>
    );
  }

  if (message.role === "user") {
    return (
      <div className="flex w-full justify-end">
        <p className="max-w-[80%] whitespace-pre-wrap rounded-2xl bg-user-bubble px-4 py-2.5 text-[14px] leading-relaxed break-words text-foreground">
          {message.content}
        </p>
      </div>
    );
  }

  return (
    <div className="group/msg flex w-full max-w-[68ch] flex-col gap-2">
      <div
        className={cn(
          "prose prose-sm max-w-none text-[14px] leading-[1.7] break-words dark:prose-invert prose-p:my-2 prose-p:first:mt-0 prose-p:last:mb-0 prose-headings:mb-2 prose-headings:mt-5 prose-headings:text-[14.5px] prose-headings:font-semibold prose-headings:tracking-tight prose-li:my-1 prose-ol:my-2.5 prose-ul:my-2.5 prose-pre:rounded-xl prose-pre:bg-secondary prose-pre:text-foreground prose-strong:font-semibold prose-strong:text-foreground prose-a:text-evidence",
          message.error &&
            "rounded-xl border border-destructive/25 bg-destructive/10 px-4 py-3 text-destructive prose-p:text-destructive prose-strong:text-destructive"
        )}
      >
        {body ? (
          <ReactMarkdown
            remarkPlugins={[remarkGfm, remarkCitationLinks]}
            components={{ a: CitationAnchor }}
          >
            {body}
          </ReactMarkdown>
        ) : (
          <span className="inline-flex items-center gap-1.5 py-1">
            <span className="size-1.5 animate-pulse rounded-full bg-muted-foreground/60" />
            <span className="size-1.5 animate-pulse rounded-full bg-muted-foreground/45 [animation-delay:150ms]" />
            <span className="size-1.5 animate-pulse rounded-full bg-muted-foreground/30 [animation-delay:300ms]" />
          </span>
        )}
      </div>

      {citations.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 pt-1">
          <span className="mr-0.5 text-[11.5px] font-medium text-muted-foreground">
            Sources
          </span>
          {citations.map((citation, index) =>
            (citation.page || citation.chunk) && onCitationClick ? (
              <CitationChip
                key={citationKey(citation, index)}
                citation={citation}
                label={pageLabel(citation)}
                documentFileName={documentFileName}
                onClick={onCitationClick}
              />
            ) : (
              <span
                key={citationKey(citation, index)}
                className="inline-flex items-center rounded-full border border-border bg-secondary px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground"
              >
                {pageLabel(citation)}
              </span>
            )
          )}
        </div>
      ) : null}

      {(canRetry || (message.content && !message.streaming)) ? (
        <div
          className={cn(
            "flex items-center gap-1 pt-0.5 transition-opacity focus-within:opacity-100",
            message.error
              ? "opacity-100"
              : "opacity-60 sm:opacity-0 sm:group-hover/msg:opacity-100"
          )}
        >
          {message.content && !message.streaming ? (
            <button
              type="button"
              onClick={handleCopy}
              aria-label="Copy answer"
              className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11.5px] font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            >
              {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
              {copied ? "Copied" : "Copy"}
            </button>
          ) : null}
          {canRetry ? (
            <button
              type="button"
              onClick={() => onRetry?.(message.retryPrompt!)}
              aria-label="Retry message"
              className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11.5px] font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            >
              <RotateCcw className="size-3" />
              Retry
            </button>
          ) : null}
        </div>
      ) : null}

      {isLatestAssistant &&
      !message.streaming &&
      !message.error &&
      message.followups &&
      message.followups.length > 0 &&
      onFollowupClick ? (
        <div
          data-followup-chips
          className="flex flex-wrap gap-1.5 pt-1"
          aria-label="Suggested follow-up questions"
        >
          {message.followups.map((question) => (
            <button
              key={question}
              type="button"
              disabled={followupDisabled}
              onClick={() => onFollowupClick(question)}
              className="rounded-full border border-border bg-card px-3 py-1 text-left text-[12px] font-medium text-muted-foreground transition-colors hover:border-border-strong hover:bg-secondary hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
            >
              {question}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
