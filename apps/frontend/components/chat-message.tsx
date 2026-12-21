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
};

type ChatMessageProps = {
  message: Message;
  documentFileName?: string | null;
  onRetry?: (prompt: string) => void;
  onCitationClick?: (citation: Citation) => void;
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
      nodes.push({ type: "text", value: value.slice(lastIndex, match.index) });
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

      const nested = insideLink || node.type === "link" || node.type === "linkReference";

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
          className="mx-0.5 inline-flex items-center border-primary/30"
        />
      );
    }

    return (
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        className="text-primary underline underline-offset-4"
      >
        {children}
      </a>
    );
  }

  if (message.role === "user") {
    return (
      <div className="flex w-full flex-col items-end gap-1.5">
        <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
          You
        </span>
        <p className="max-w-[82%] whitespace-pre-wrap border border-sidebar-border/40 bg-sidebar px-3.5 py-2.5 text-[13.5px] leading-6 break-words text-white dark:border-primary/30 dark:bg-primary/20 dark:text-foreground">
          {message.content}
        </p>
      </div>
    );
  }

  return (
    <div
      className={cn(
        "group/msg flex w-full max-w-[66ch] flex-col gap-2 border-l-2 pl-4",
        message.error ? "border-destructive" : "border-primary"
      )}
    >
      <div className="flex items-center justify-between gap-3">
        <span
          className={cn(
            "font-mono text-[10px] uppercase tracking-[0.14em]",
            message.error ? "text-destructive" : "text-muted-foreground"
          )}
        >
          {message.error ? "Error" : "Assistant"}
        </span>

        <div
          className={cn(
            "flex items-center gap-1 transition-opacity focus-within:opacity-100",
            message.error
              ? "opacity-100"
              : "opacity-70 sm:opacity-0 sm:group-hover/msg:opacity-100"
          )}
        >
          {canRetry ? (
            <button
              type="button"
              onClick={() => onRetry?.(message.retryPrompt!)}
              aria-label="Retry message"
              className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
            >
              <RotateCcw className="size-3" />
              Retry
            </button>
          ) : null}
          {message.content && !message.streaming ? (
            <button
              type="button"
              onClick={handleCopy}
              aria-label="Copy answer"
              className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
            >
              {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
              {copied ? "Copied" : "Copy"}
            </button>
          ) : null}
        </div>
      </div>

      <div
        className={cn(
          "prose prose-sm max-w-none text-[13.5px] leading-6 break-words dark:prose-invert prose-p:my-2 prose-headings:mb-2 prose-headings:mt-4 prose-headings:font-semibold prose-headings:tracking-tight prose-li:my-0.5 prose-ol:my-2 prose-pre:bg-foreground/[0.05] prose-pre:text-foreground prose-code:bg-foreground/[0.06] prose-code:px-1 prose-code:py-0.5 prose-code:text-[0.85em] prose-code:font-normal prose-strong:text-foreground prose-strong:font-semibold prose-a:text-primary",
          message.error && "text-destructive"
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
          <span className="inline-block size-1.5 animate-pulse bg-foreground/50" />
        )}
      </div>

      {citations.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2 pt-1.5">
          <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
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
                className="border border-border bg-secondary px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-muted-foreground"
              >
                {pageLabel(citation)}
              </span>
            )
          )}
        </div>
      ) : null}
    </div>
  );
}
