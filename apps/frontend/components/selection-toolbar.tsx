"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { Check, Copy, MessageSquarePlus, Sparkles } from "lucide-react";

import { cn } from "@/lib/utils";

export const MIN_SELECTION_CHARS = 8;
export const MAX_SELECTION_CHARS = 2000;
const SELECTION_DEBOUNCE_MS = 120;
const TOOLBAR_GAP_PX = 8;
const VIEWPORT_PADDING_PX = 8;
const COPY_FEEDBACK_MS = 1400;

export type PassageSelection = {
  text: string;
  /** True when the original selection exceeded MAX_SELECTION_CHARS. */
  truncated: boolean;
  page: number | null;
  chunk: number | null;
  sourceKind: "pdf" | "text";
};

export function formatSelectionCoordinate(
  selection: Pick<PassageSelection, "page" | "chunk">
): string | null {
  if (selection.page !== null && selection.page > 0) {
    return `p. ${selection.page}`;
  }
  if (selection.chunk !== null && selection.chunk > 0) {
    return `chunk ${selection.chunk}`;
  }
  return null;
}

export function formatCopyCitation(
  selection: PassageSelection,
  fileName: string
): string {
  const coord = formatSelectionCoordinate(selection);
  const text = selection.truncated ? `${selection.text}…` : selection.text;
  return coord
    ? `"${text}" (${fileName}, ${coord})`
    : `"${text}" (${fileName})`;
}

export function formatExplainPrompt(selection: PassageSelection): string {
  const coord = formatSelectionCoordinate(selection);
  const excerpt = selection.truncated ? `${selection.text}…` : selection.text;
  const header = coord
    ? `Explain this passage from ${coord} in plain language, anchored to the document:`
    : "Explain this passage in plain language, anchored to the document:";
  return `${header}\n\n> ${excerpt}`;
}

export function formatQuotedQuestion(
  selection: PassageSelection,
  question: string
): string {
  const coord = formatSelectionCoordinate(selection);
  const excerpt = selection.truncated ? `${selection.text}…` : selection.text;
  const attribution = coord ? ` (${coord})` : "";
  return `> "${excerpt}"${attribution}\n\n${question.trim()}`;
}

function getElementFromNode(node: Node | null): Element | null {
  if (!node) {
    return null;
  }
  return node instanceof Element ? node : node.parentElement;
}

function getChunkFromNode(node: Node | null): number | null {
  const el = getElementFromNode(node);
  const chunkEl = el?.closest<HTMLElement>("[data-chunk]");
  if (!chunkEl?.dataset.chunk) {
    return null;
  }
  const parsed = Number.parseInt(chunkEl.dataset.chunk, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function getSelectionRect(range: Range): DOMRect | null {
  const rect = range.getBoundingClientRect();
  if (rect.width > 0 || rect.height > 0) {
    return rect;
  }
  const rects = range.getClientRects();
  for (let i = 0; i < rects.length; i += 1) {
    if (rects[i].width > 0 || rects[i].height > 0) {
      return rects[i];
    }
  }
  return null;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall back to execCommand below for restricted contexts.
    }
  }

  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

const MOBILE_MEDIA_QUERY = "(max-width: 767px)";

function subscribeMobile(callback: () => void) {
  if (typeof window === "undefined" || !window.matchMedia) {
    return () => {};
  }
  const media = window.matchMedia(MOBILE_MEDIA_QUERY);
  media.addEventListener("change", callback);
  return () => media.removeEventListener("change", callback);
}

function getIsMobileClient() {
  if (typeof window === "undefined" || !window.matchMedia) {
    return false;
  }
  return window.matchMedia(MOBILE_MEDIA_QUERY).matches;
}

function getIsMobileServer() {
  return false;
}

type AnchorRect = {
  centerX: number;
  top: number;
  bottom: number;
  paneWidth: number;
  paneHeight: number;
};

type ActiveSelectionState = {
  selection: PassageSelection;
  anchor: AnchorRect;
};

type SelectionToolbarProps = {
  /** DOM element whose text can trigger this toolbar (e.g. PDF page or article). */
  containerRef: RefObject<HTMLElement | null>;
  /** Positioned ancestor inside the viewer pane used for coordinate clamping. */
  positionRef: RefObject<HTMLElement | null>;
  /** Scroll viewport whose scroll events dismiss the toolbar. */
  scrollContainerRef: RefObject<HTMLElement | null>;
  fileName: string;
  sourceKind: "pdf" | "text";
  page?: number | null;
  isActive?: boolean;
  /** When non-null, Explain & Ask are disabled with this reason while Copy + Cite stays active. */
  aiDisabledReason?: string | null;
  /** Optional mobile bottom offset class (e.g. "bottom-14" above PDF footer controls). */
  dockOffsetClass?: string;
  onExplain?: (selection: PassageSelection) => void;
  onAsk?: (selection: PassageSelection) => void;
};

export function SelectionToolbar({
  containerRef,
  positionRef,
  scrollContainerRef,
  fileName,
  sourceKind,
  page = null,
  isActive = true,
  aiDisabledReason = null,
  dockOffsetClass = "bottom-3",
  onExplain,
  onAsk,
}: SelectionToolbarProps) {
  const toolbarRef = useRef<HTMLDivElement>(null);
  const debounceTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const isPointerDownRef = useRef(false);
  const isMobile = useSyncExternalStore(
    subscribeMobile,
    getIsMobileClient,
    getIsMobileServer
  );

  const [state, setState] = useState<ActiveSelectionState | null>(null);
  const [copied, setCopied] = useState(false);

  const clearTimers = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  const dismiss = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopied(false);
    setState(null);
  }, []);

  const evaluateSelection = useCallback(() => {
    if (!isActive) {
      dismiss();
      return;
    }

    const container = containerRef.current;
    const positionEl = positionRef.current;
    if (!container || !positionEl) {
      dismiss();
      return;
    }

    const domSelection = window.getSelection();
    if (!domSelection || domSelection.isCollapsed || domSelection.rangeCount === 0) {
      dismiss();
      return;
    }

    const range = domSelection.getRangeAt(0);
    const startEl = getElementFromNode(range.startContainer);
    const endEl = getElementFromNode(range.endContainer);

    if (!startEl || !endEl || !container.contains(startEl) || !container.contains(endEl)) {
      dismiss();
      return;
    }

    const normalized = range.toString().replace(/\s+/g, " ").trim();
    if (normalized.length < MIN_SELECTION_CHARS) {
      dismiss();
      return;
    }

    const rect = getSelectionRect(range);
    if (!rect) {
      dismiss();
      return;
    }

    const paneRect = positionEl.getBoundingClientRect();
    const truncated = normalized.length > MAX_SELECTION_CHARS;
    const text = truncated
      ? normalized.slice(0, MAX_SELECTION_CHARS).trimEnd()
      : normalized;
    const chunk =
      sourceKind === "text" ? getChunkFromNode(range.startContainer) : null;

    setCopied(false);
    setState({
      selection: {
        text,
        truncated,
        page: sourceKind === "pdf" ? page : null,
        chunk,
        sourceKind,
      },
      anchor: {
        centerX: rect.left - paneRect.left + rect.width / 2,
        top: rect.top - paneRect.top,
        bottom: rect.bottom - paneRect.top,
        paneWidth: paneRect.width,
        paneHeight: paneRect.height,
      },
    });
  }, [containerRef, dismiss, isActive, page, positionRef, sourceKind]);

  useEffect(() => {
    return () => {
      clearTimers();
    };
  }, [clearTimers]);

  useEffect(() => {
    const scrollViewport = scrollContainerRef.current;

    const scheduleEvaluation = () => {
      if (isPointerDownRef.current) {
        return;
      }
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = null;
        evaluateSelection();
      }, SELECTION_DEBOUNCE_MS);
    };

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && toolbarRef.current?.contains(target)) {
        return;
      }
      isPointerDownRef.current = true;
      dismiss();
    };

    const handlePointerUp = () => {
      if (!isPointerDownRef.current) {
        return;
      }
      isPointerDownRef.current = false;
      scheduleEvaluation();
    };

    const handleScroll = () => {
      dismiss();
    };

    const handleResize = () => {
      dismiss();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && toolbarRef.current) {
        event.stopPropagation();
        dismiss();
      }
    };

    document.addEventListener("selectionchange", scheduleEvaluation);
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("pointerup", handlePointerUp);
    document.addEventListener("pointercancel", handlePointerUp);
    window.addEventListener("resize", handleResize);
    window.addEventListener("keydown", handleKeyDown, true);
    scrollViewport?.addEventListener("scroll", handleScroll, { passive: true });

    return () => {
      document.removeEventListener("selectionchange", scheduleEvaluation);
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("pointerup", handlePointerUp);
      document.removeEventListener("pointercancel", handlePointerUp);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("keydown", handleKeyDown, true);
      scrollViewport?.removeEventListener("scroll", handleScroll);
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, [dismiss, evaluateSelection, scrollContainerRef]);

  // Clamp the floating desktop toolbar inside the viewer pane directly on the
  // DOM node so positioning is exact on the very first frame with no flicker.
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !state || isMobile) {
      return;
    }

    const { anchor } = state;
    const width = toolbar.offsetWidth;
    const height = toolbar.offsetHeight;

    const maxLeft = Math.max(
      VIEWPORT_PADDING_PX,
      anchor.paneWidth - width - VIEWPORT_PADDING_PX
    );
    const left = Math.min(
      maxLeft,
      Math.max(VIEWPORT_PADDING_PX, anchor.centerX - width / 2)
    );

    const preferAbove = anchor.top - height - TOOLBAR_GAP_PX;
    const fallbackBelow = anchor.bottom + TOOLBAR_GAP_PX;
    const maxTop = Math.max(
      VIEWPORT_PADDING_PX,
      anchor.paneHeight - height - VIEWPORT_PADDING_PX
    );
    const top =
      preferAbove >= VIEWPORT_PADDING_PX
        ? Math.min(maxTop, preferAbove)
        : Math.min(maxTop, Math.max(VIEWPORT_PADDING_PX, fallbackBelow));

    toolbar.style.left = `${Math.round(left)}px`;
    toolbar.style.top = `${Math.round(top)}px`;
  }, [isMobile, state]);

  if (!isActive || !state) {
    return null;
  }

  const { selection } = state;
  const coord = formatSelectionCoordinate(selection);
  const aiDisabled = Boolean(aiDisabledReason) || !onExplain || !onAsk;

  function handleExplainClick() {
    if (!onExplain || aiDisabledReason) {
      return;
    }
    const chosen = selection;
    window.getSelection()?.removeAllRanges();
    dismiss();
    onExplain(chosen);
  }

  function handleAskClick() {
    if (!onAsk || aiDisabledReason) {
      return;
    }
    const chosen = selection;
    window.getSelection()?.removeAllRanges();
    dismiss();
    onAsk(chosen);
  }

  async function handleCopyClick() {
    const ok = await copyTextToClipboard(formatCopyCitation(selection, fileName));
    if (!ok) {
      return;
    }
    setCopied(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopied(false);
      setState(null);
    }, COPY_FEEDBACK_MS);
  }

  return (
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label="Selection actions"
      data-selection-toolbar
      onMouseDown={(event) => event.preventDefault()}
      className={cn(
        "z-30 flex items-center gap-1 rounded-xl border border-border-strong bg-popover/95 p-1 text-popover-foreground shadow-popover backdrop-blur-sm",
        isMobile
          ? cn("absolute inset-x-3 justify-between", dockOffsetClass)
          : "pointer-events-auto absolute max-w-[calc(100%-16px)]"
      )}
    >
      <div className="flex min-w-0 items-center gap-0.5">
        <button
          type="button"
          onClick={handleExplainClick}
          disabled={aiDisabled}
          title={aiDisabledReason ?? "Explain this passage in chat"}
          className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg bg-primary px-2.5 text-[12px] font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:bg-secondary disabled:text-muted-foreground disabled:opacity-65"
        >
          <Sparkles className="size-3 shrink-0" />
          <span>Explain</span>
        </button>

        <button
          type="button"
          onClick={handleAskClick}
          disabled={aiDisabled}
          title={aiDisabledReason ?? "Quote this passage in the chat composer"}
          className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[12px] font-medium text-popover-foreground transition-colors hover:bg-secondary disabled:cursor-not-allowed disabled:text-muted-foreground disabled:opacity-60"
        >
          <MessageSquarePlus className="size-3 shrink-0 text-muted-foreground" />
          <span>Ask</span>
        </button>

        <div aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-border" />

        <button
          type="button"
          onClick={() => void handleCopyClick()}
          title={
            coord
              ? `Copy quote with citation (${coord})`
              : "Copy quote with citation"
          }
          className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[12px] font-medium text-popover-foreground transition-colors hover:bg-secondary"
        >
          {copied ? (
            <Check className="size-3 shrink-0 text-emerald-500" />
          ) : (
            <Copy className="size-3 shrink-0 text-muted-foreground" />
          )}
          <span>{copied ? "Copied" : "Copy + Cite"}</span>
        </button>
      </div>

      {coord || selection.truncated ? (
        <div className="flex shrink-0 items-center gap-1 pl-1 pr-1.5">
          {coord ? (
            <span className="font-mono text-[10.5px] leading-none tabular-nums text-muted-foreground">
              {coord}
            </span>
          ) : null}
          {selection.truncated ? (
            <span
              title={`Selection trimmed to ${MAX_SELECTION_CHARS.toLocaleString()} characters`}
              className="rounded bg-secondary px-1 py-0.5 text-[10px] font-medium leading-none text-muted-foreground"
            >
              2k max
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
