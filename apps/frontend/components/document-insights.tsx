"use client";

import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronUp, Sparkles } from "lucide-react";

import { ScrollArea } from "@/components/scroll-area";
import type { DocumentSummary } from "@/lib/workspace-types";

type DocumentInsightsProps = {
  document: DocumentSummary;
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

export function DocumentInsights({ document }: DocumentInsightsProps) {
  const [openAnswers, setOpenAnswers] = useState<Record<number, boolean>>({});

  const summary = document.summary?.trim();
  const keyPoints = document.keyPoints ?? [];
  const actionItems = document.actionItems ?? [];
  const quiz = document.quiz ?? [];
  const hasInsights =
    Boolean(summary) ||
    keyPoints.length > 0 ||
    actionItems.length > 0 ||
    quiz.length > 0;

  if (!hasInsights) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
        <div className="flex size-10 items-center justify-center rounded-xl border border-border bg-card shadow-composer">
          <Sparkles className="size-4 text-muted-foreground" />
        </div>
        <div className="flex flex-col gap-1">
          <p className="text-[14px] font-medium text-foreground">
            No insights yet
          </p>
          <p className="max-w-xs text-[12.5px] leading-relaxed text-muted-foreground">
            {document.status === "ready"
              ? "A summary was not generated for this document. Re-uploading it will try again."
              : "A summary, key points, action items, and a short quiz are generated automatically once indexing finishes."}
          </p>
        </div>
      </div>
    );
  }

  return (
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
              {keyPoints.map((point) => (
                <li
                  key={point}
                  className="flex gap-3 text-[13.5px] leading-[1.65] text-foreground/85"
                >
                  <span
                    aria-hidden
                    className="mt-[10px] size-1.5 shrink-0 rounded-full bg-muted-foreground/50"
                  />
                  <span>{point}</span>
                </li>
              ))}
            </ul>
          </Section>
        ) : null}

        {actionItems.length > 0 ? (
          <Section title="Action items">
            <ul className="flex flex-col gap-2">
              {actionItems.map((item) => (
                <li
                  key={item}
                  className="flex gap-3 text-[13.5px] leading-[1.65] text-foreground/85"
                >
                  <span
                    aria-hidden
                    className="mt-[7px] size-3.5 shrink-0 rounded-[4px] border border-border-strong bg-card"
                  />
                  <span>{item}</span>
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
  );
}
