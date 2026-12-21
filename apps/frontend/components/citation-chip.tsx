"use client";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { ArrowUpRight, Check, Copy } from "lucide-react";

import { cn } from "@/lib/utils";
import type { Citation } from "@/lib/workspace-types";

const OPEN_DELAY_MS = 150;
const CLOSE_DELAY_MS = 120;
const CARD_MAX_WIDTH = 340;
const VIEWPORT_MARGIN = 12;
const GAP = 8;

type CitationChipProps = {
  citation: Citation;
  label: string;
  documentFileName?: string | null;
  onClick: (citation: Citation) => void;
  className?: string;
};

function formatCoordinateHeader(citation: Citation): string {
  const parts: string[] = [];
  if (citation.page) {
    parts.push(`PAGE ${citation.page}`);
  }
  if (citation.chunk) {
    parts.push(`CHUNK ${citation.chunk}`);
  }
  if (parts.length === 0) {
    return "EXACT EXCERPT";
  }
  return `EXACT EXCERPT · ${parts.join(", ")}`;
}

function formatCopyText(
  citation: Citation,
  documentFileName?: string | null
): string {
  const snippet = (citation.snippet ?? "").trim();
  const refParts: string[] = [];
  if (documentFileName) {
    refParts.push(documentFileName);
  }
  if (citation.page) {
    refParts.push(`p. ${citation.page}`);
  } else if (citation.chunk) {
    refParts.push(`chunk ${citation.chunk}`);
  }
  if (refParts.length === 0) {
    return `"${snippet}"`;
  }
  return `"${snippet}" (${refParts.join(", ")})`;
}

/**
 * Clickable citation coordinate chip with a flat, 0px Drafting Vellum quote
 * card on hover (150ms delay), keyboard focus, or first mobile tap when the
 * citation carries a source snippet.
 */
export function CitationChip({
  citation,
  label,
  documentFileName,
  onClick,
  className,
}: CitationChipProps) {
  const snippet = citation.snippet?.trim() || null;
  const cardId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointerTypeRef = useRef<string>("mouse");
  const suppressNextFocusOpenRef = useRef(false);

  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [position, setPosition] = useState<{
    top: number;
    left: number;
    placement: "above" | "below";
  } | null>(null);

  const clearTimers = useCallback(() => {
    if (openTimerRef.current) {
      clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const closeImmediately = useCallback(() => {
    clearTimers();
    setOpen(false);
  }, [clearTimers]);

  const scheduleOpen = useCallback(() => {
    if (!snippet) {
      return;
    }
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (open || openTimerRef.current) {
      return;
    }
    openTimerRef.current = setTimeout(() => {
      openTimerRef.current = null;
      setOpen(true);
    }, OPEN_DELAY_MS);
  }, [open, snippet]);

  const scheduleClose = useCallback(() => {
    if (openTimerRef.current) {
      clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
    }
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setOpen(false);
    }, CLOSE_DELAY_MS);
  }, []);

  useEffect(() => {
    return () => clearTimers();
  }, [clearTimers]);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) {
      return;
    }
    const rect = trigger.getBoundingClientRect();
    const cardWidth = Math.min(
      CARD_MAX_WIDTH,
      window.innerWidth - VIEWPORT_MARGIN * 2
    );
    const cardHeight = cardRef.current?.offsetHeight ?? 156;

    const spaceAbove = rect.top - VIEWPORT_MARGIN;
    const spaceBelow = window.innerHeight - rect.bottom - VIEWPORT_MARGIN;
    const placement: "above" | "below" =
      spaceAbove >= cardHeight + GAP || spaceAbove >= spaceBelow
        ? "above"
        : "below";

    const rawTop =
      placement === "above" ? rect.top - cardHeight - GAP : rect.bottom + GAP;
    const top = Math.max(
      VIEWPORT_MARGIN,
      Math.min(rawTop, window.innerHeight - cardHeight - VIEWPORT_MARGIN)
    );
    const left = Math.max(
      VIEWPORT_MARGIN,
      Math.min(rect.left, window.innerWidth - cardWidth - VIEWPORT_MARGIN)
    );

    setPosition({ top, left, placement });
  }, []);

  useLayoutEffect(() => {
    if (!open || !snippet) {
      return;
    }
    updatePosition();
    const frame = requestAnimationFrame(updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    window.addEventListener("resize", updatePosition);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", updatePosition, true);
      window.removeEventListener("resize", updatePosition);
    };
  }, [open, snippet, updatePosition]);

  useEffect(() => {
    if (!open) {
      return;
    }

    function handleKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key === "Escape") {
        event.stopPropagation();
        const focusedInsideCard =
          cardRef.current?.contains(document.activeElement) ?? false;
        closeImmediately();
        if (focusedInsideCard) {
          suppressNextFocusOpenRef.current = true;
          triggerRef.current?.focus();
        }
      }
    }

    function handlePointerDown(event: globalThis.PointerEvent) {
      const target = event.target as Node | null;
      if (
        target &&
        !triggerRef.current?.contains(target) &&
        !cardRef.current?.contains(target)
      ) {
        closeImmediately();
      }
    }

    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [closeImmediately, open]);

  function handlePointerDown(event: PointerEvent<HTMLButtonElement>) {
    pointerTypeRef.current = event.pointerType;
  }

  function handleTriggerClick() {
    if (snippet && pointerTypeRef.current === "touch" && !open) {
      clearTimers();
      setOpen(true);
      return;
    }
    closeImmediately();
    onClick(citation);
  }

  function handleTriggerFocus() {
    if (suppressNextFocusOpenRef.current) {
      suppressNextFocusOpenRef.current = false;
      return;
    }
    if (!snippet) {
      return;
    }
    if (pointerTypeRef.current === "touch") {
      return;
    }
    clearTimers();
    setOpen(true);
  }

  function handleBlur(event: FocusEvent<HTMLButtonElement | HTMLDivElement>) {
    const next = event.relatedTarget as Node | null;
    if (
      next &&
      (triggerRef.current?.contains(next) || cardRef.current?.contains(next))
    ) {
      return;
    }
    scheduleClose();
  }

  function handleTriggerKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      closeImmediately();
    }
  }

  async function handleCopyQuote() {
    if (!snippet) {
      return;
    }
    try {
      await navigator.clipboard.writeText(
        formatCopyText(citation, documentFileName)
      );
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable; no-op.
    }
  }

  const jumpTitle = citation.page
    ? `Jump to page ${citation.page}`
    : `Jump to chunk ${citation.chunk}`;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        title={jumpTitle}
        aria-expanded={snippet ? open : undefined}
        aria-controls={snippet && open ? cardId : undefined}
        onPointerDown={handlePointerDown}
        onMouseEnter={scheduleOpen}
        onMouseLeave={scheduleClose}
        onFocus={handleTriggerFocus}
        onBlur={handleBlur}
        onKeyDown={handleTriggerKeyDown}
        onClick={handleTriggerClick}
        className={cn(
          "border border-primary/25 bg-accent px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums text-accent-foreground transition-colors hover:bg-primary hover:text-primary-foreground",
          className
        )}
      >
        {label}
      </button>

      {snippet && open && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={cardRef}
              id={cardId}
              role="dialog"
              aria-modal="false"
              aria-label="Citation quote"
              data-citation-quote-card
              data-placement={position?.placement ?? "above"}
              onMouseEnter={clearTimers}
              onMouseLeave={scheduleClose}
              onBlur={handleBlur}
              style={{
                position: "fixed",
                top: position?.top ?? -9999,
                left: position?.left ?? -9999,
                width: `min(${CARD_MAX_WIDTH}px, calc(100vw - ${VIEWPORT_MARGIN * 2}px))`,
                visibility: position ? "visible" : "hidden",
              }}
              className="z-50 border border-primary bg-card text-card-foreground"
            >
              <div className="border-b border-border bg-secondary px-3 py-1.5 font-mono text-[10px] font-medium uppercase tracking-[0.14em] tabular-nums text-muted-foreground">
                {formatCoordinateHeader(citation)}
              </div>

              <div className="px-3 py-2.5">
                <blockquote className="m-0 border-l-2 border-primary/40 pl-2.5 font-sans text-[12.5px] leading-[1.6] text-foreground">
                  {snippet}
                </blockquote>
              </div>

              <div className="flex items-center justify-between gap-2 border-t border-border bg-background px-3 py-2">
                <button
                  type="button"
                  onClick={() => {
                    closeImmediately();
                    onClick(citation);
                  }}
                  className="inline-flex h-7 items-center gap-1.5 bg-primary px-2.5 font-sans text-[11.5px] font-medium text-primary-foreground transition-colors hover:bg-primary/90"
                >
                  <ArrowUpRight className="size-3.5" />
                  Jump &amp; highlight
                </button>
                <button
                  type="button"
                  onClick={() => void handleCopyQuote()}
                  className="inline-flex h-7 items-center gap-1.5 border border-border bg-card px-2.5 font-sans text-[11.5px] font-medium text-foreground transition-colors hover:bg-muted"
                >
                  {copied ? (
                    <Check className="size-3.5 text-primary" />
                  ) : (
                    <Copy className="size-3.5" />
                  )}
                  {copied ? "Copied" : "Copy quote"}
                </button>
              </div>
            </div>,
            document.body
          )
        : null}
    </>
  );
}
