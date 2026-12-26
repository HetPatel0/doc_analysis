"use client";

import { useState, type ReactNode } from "react";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  LoaderCircle,
  RefreshCw,
  Sparkles,
} from "lucide-react";

import { CitationChip } from "@/components/citation-chip";
import { ScrollArea } from "@/components/scroll-area";
import {
  normalizeInsightItem,
  type Citation,
  type DocumentSummary,
  type InsightItem,
  type QuizQuestion,
} from "@/lib/workspace-types";

type DocumentInsightsProps = {
  document: DocumentSummary;
  onCitationClick?: (citation: Citation) => void;
  onRegenerate?: () => void;
  isRegenerating?: boolean;
};

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3 py-5 first:pt-0 last:pb-0">
      <h2 className="text-[12.5px] font-semibold tracking-tight text-foreground">
        {title}
      </h2>
      {children}
    </section>
  );
}

function formatChipLabel(
  page?: number | null,
  chunk?: number | null
): string | null {
  if (page && page > 0) {
    return `p. ${page}`;
  }
  if (chunk && chunk > 0) {
    return `chunk ${chunk}`;
  }
  return null;
}

function toCitation(
  page?: number | null,
  chunk?: number | null,
  snippet?: string | null
): Citation | null {
  const label = formatChipLabel(page, chunk);
  if (!label) {
    return null;
  }
  const fullParts: string[] = [];
  if (page && page > 0) {
    fullParts.push(`p. ${page}`);
  }
  if (chunk && chunk > 0) {
    fullParts.push(`chunk ${chunk}`);
  }
  return {
    label: fullParts.join(", "),
    page: page && page > 0 ? page : null,
    chunk: chunk && chunk > 0 ? chunk : null,
    snippet: snippet ?? null,
  };
}

function formatCoverageBadge(coverage: number | null | undefined): string | null {
  if (typeof coverage !== "number" || !Number.isFinite(coverage)) {
    return null;
  }
  const percent = Math.round(Math.min(1, Math.max(0, coverage)) * 100);
  if (percent >= 100) {
    return "100% OF DOCUMENT";
  }
  return `COVERED ${percent}%`;
}

function formatMarkdownRef(page?: number | null, chunk?: number | null): string {
  const label = formatChipLabel(page, chunk);
  return label ? ` [${label}]` : "";
}

function buildInsightsMarkdown(
  fileName: string,
  summary: string | undefined,
  keyPoints: InsightItem[],
  actionItems: InsightItem[],
  quiz: QuizQuestion[]
): string {
  const sections: string[] = [`# Insights — ${fileName}`];
  if (summary) {
    sections.push(`## Summary\n\n${summary}`);
  }
  if (keyPoints.length > 0) {
    const lines = keyPoints.map(
      (item) => `- ${item.text}${formatMarkdownRef(item.page, item.chunk)}`
    );
    sections.push(`## Key points\n\n${lines.join("\n")}`);
  }
  if (actionItems.length > 0) {
    const lines = actionItems.map(
      (item) => `- [ ] ${item.text}${formatMarkdownRef(item.page, item.chunk)}`
    );
    sections.push(`## Action items\n\n${lines.join("\n")}`);
  }
  if (quiz.length > 0) {
    const lines = quiz.map(
      (item, index) =>
        `${index + 1}. **${item.question}**\n   - ${item.answer || "No answer generated."}${formatMarkdownRef(item.page, item.chunk)}`
    );
    sections.push(`## Quick quiz\n\n${lines.join("\n")}`);
  }
  return sections.join("\n\n");
}

export function DocumentInsights({
  document,
  onCitationClick,
  onRegenerate,
  isRegenerating = false,
}: DocumentInsightsProps) {
  const [openAnswers, setOpenAnswers] = useState<Record<number, boolean>>({});
  const [copied, setCopied] = useState(false);

  const summary = document.summary?.trim();
  const keyPoints = (document.keyPoints ?? []).map(normalizeInsightItem);
  const actionItems = (document.actionItems ?? []).map(normalizeInsightItem);
  const quiz = document.quiz ?? [];
  const hasInsights =
    Boolean(summary) ||
    keyPoints.length > 0 ||
    actionItems.length > 0 ||
    quiz.length > 0;
  const isBusy =
    isRegenerating ||
    (document.status === "ready" && document.insightsStatus === "pending");
  const canRegenerate = Boolean(onRegenerate) && document.status === "ready";
  const coverageLabel = formatCoverageBadge(document.insightsCoverage);

  async function handleCopyMarkdown() {
    const markdown = buildInsightsMarkdown(
      document.fileName,
      summary,
      keyPoints,
      actionItems,
      quiz
    );
    try {
      await navigator.clipboard.writeText(markdown);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable; no-op.
    }
  }

  function renderChip(page?: number | null, chunk?: number | null) {
    if (!onCitationClick) {
      return null;
    }
    const label = formatChipLabel(page, chunk);
    const citation = toCitation(page, chunk);
    if (!label || !citation) {
      return null;
    }
    return (
      <CitationChip
        citation={citation}
        label={label}
        documentFileName={document.fileName}
        onClick={onCitationClick}
        className="ml-1.5 align-baseline"
      />
    );
  }

  if (!hasInsights) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
        <div className="flex size-10 items-center justify-center rounded-xl border border-border bg-card shadow-composer">
          {isBusy ? (
            <LoaderCircle className="size-4 animate-spin text-muted-foreground" />
          ) : (
            <Sparkles className="size-4 text-muted-foreground" />
          )}
        </div>
        <div className="flex flex-col gap-1">
          <p className="text-[14px] font-medium text-foreground">
            {isBusy ? "Generating insights" : "No insights yet"}
          </p>
          <p className="max-w-xs text-[12.5px] leading-relaxed text-muted-foreground">
            {isBusy
              ? "Reading across the document to build a cited summary, takeaways, and quiz."
              : document.status === "ready"
                ? "Insights were not generated for this document. Regenerate them from the indexed chunks without re-uploading."
                : "A summary, key points, action items, and a short quiz are generated automatically once indexing finishes."}
          </p>
        </div>
        {canRegenerate && !isBusy ? (
          <button
            type="button"
            onClick={onRegenerate}
            disabled={isBusy}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border-strong bg-card px-3 text-[12.5px] font-medium text-foreground transition-colors hover:bg-secondary disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RefreshCw className="size-3.5" />
            Regenerate
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/80 bg-background/60 px-6 py-2.5">
        <div className="min-w-0">
          {coverageLabel ? (
            <span
              data-insights-coverage
              className="inline-flex items-center rounded border border-border bg-secondary/70 px-2 py-0.5 font-mono text-[10.5px] font-medium tracking-wider tabular-nums text-muted-foreground"
            >
              {coverageLabel}
            </span>
          ) : (
            <span className="font-mono text-[10.5px] tracking-wider text-muted-foreground">
              DOCUMENT INSIGHTS
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => void handleCopyMarkdown()}
            aria-label="Copy Markdown"
            className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border bg-card px-2.5 text-[12px] font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
          >
            {copied ? (
              <Check className="size-3.5 text-emerald-500" />
            ) : (
              <Copy className="size-3.5" />
            )}
            {copied ? "Copied" : "Copy Markdown"}
          </button>
          {canRegenerate ? (
            <button
              type="button"
              onClick={onRegenerate}
              disabled={isBusy}
              aria-label="Regenerate insights"
              className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border bg-card px-2.5 text-[12px] font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
            >
              <RefreshCw
                className={isBusy ? "size-3.5 animate-spin" : "size-3.5"}
              />
              {isBusy ? "Regenerating…" : "Regenerate"}
            </button>
          ) : null}
        </div>
      </div>

      <ScrollArea className="flex-1">
        <div className="divide-y divide-border px-6 py-6">
          {summary ? (
            <Section title="Summary">
              <p className="whitespace-pre-wrap text-[13.5px] leading-[1.68] text-foreground/85">
                {summary}
              </p>
            </Section>
          ) : null}

          {keyPoints.length > 0 ? (
            <Section title="Key points">
              <ul className="flex flex-col gap-2">
                {keyPoints.map((point, index) => (
                  <li
                    key={`${index}-${point.text}`}
                    className="flex gap-3 text-[13.5px] leading-[1.65] text-foreground/85"
                  >
                    <span
                      aria-hidden
                      className="mt-[10px] size-1.5 shrink-0 rounded-full bg-muted-foreground/50"
                    />
                    <span className="min-w-0">
                      {point.text}
                      {renderChip(point.page, point.chunk)}
                    </span>
                  </li>
                ))}
              </ul>
            </Section>
          ) : null}

          {actionItems.length > 0 ? (
            <Section title="Action items">
              <ul className="flex flex-col gap-2">
                {actionItems.map((item, index) => (
                  <li
                    key={`${index}-${item.text}`}
                    className="flex gap-3 text-[13.5px] leading-[1.65] text-foreground/85"
                  >
                    <span
                      aria-hidden
                      className="mt-[7px] size-3.5 shrink-0 rounded-[4px] border border-border-strong bg-card"
                    />
                    <span className="min-w-0">
                      {item.text}
                      {renderChip(item.page, item.chunk)}
                    </span>
                  </li>
                ))}
              </ul>
            </Section>
          ) : null}

          {quiz.length > 0 ? (
            <Section title="Quick quiz">
              <ol className="flex flex-col gap-3">
                {quiz.map((item, index) => {
                  const isOpen = Boolean(openAnswers[index]);

                  return (
                    <li
                      key={`${index}-${item.question}`}
                      className="flex flex-col gap-2 rounded-xl border border-border bg-card p-3.5"
                    >
                      <p className="text-[13.5px] leading-relaxed text-foreground">
                        <span className="mr-2 font-mono text-[11.5px] tabular-nums text-muted-foreground">
                          {index + 1}.
                        </span>
                        {item.question}
                      </p>
                      <button
                        type="button"
                        aria-expanded={isOpen}
                        onClick={() =>
                          setOpenAnswers((current) => ({
                            ...current,
                            [index]: !current[index],
                          }))
                        }
                        className="inline-flex w-fit items-center gap-1 rounded-md px-2 py-1 text-[12px] font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                      >
                        {isOpen ? (
                          <ChevronUp className="size-3.5" />
                        ) : (
                          <ChevronDown className="size-3.5" />
                        )}
                        {isOpen ? "Hide answer" : "Show answer"}
                      </button>
                      {isOpen ? (
                        <p className="rounded-lg bg-secondary/70 px-3 py-2.5 text-[13px] leading-relaxed text-foreground/90">
                          {item.answer || "No answer generated."}
                          {renderChip(item.page, item.chunk)}
                        </p>
                      ) : null}
                    </li>
                  );
                })}
              </ol>
            </Section>
          ) : null}
        </div>
      </ScrollArea>
    </div>
  );
}
