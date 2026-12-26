"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { Document, Page, pdfjs, type DocumentProps } from "react-pdf";
import "react-pdf/dist/Page/AnnotationLayer.css";
import "react-pdf/dist/Page/TextLayer.css";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ExternalLink,
  LoaderCircle,
  Minus,
  Plus,
  Search,
  X,
} from "lucide-react";

import { ScrollArea } from "@/components/scroll-area";
import {
  SelectionToolbar,
  type PassageSelection,
} from "@/components/selection-toolbar";
import { invalidatePdfCache, loadPdfData } from "@/lib/pdf-cache";
import {
  MAX_TOTAL_MATCHES,
  highlightPdfTextLayer,
  scrollHighlightIntoViewport,
  searchPdfDocument,
  sharedPdfTextCache,
  type PdfSearchMatch,
} from "@/lib/pdf-highlight";
import { cn } from "@/lib/utils";

pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";

type PdfViewerProps = {
  documentId: string;
  fileUrl: string;
  page: number;
  onPageChange: (page: number) => void;
  /** Called when load clamps an out-of-range page without clearing citation state. */
  onClampPage?: (page: number) => void;
  /** Optional excerpt to highlight on the active page (pairs with F02). */
  highlightText?: string | null;
  /** Incremented on each citation click so re-clicks replay scroll/pulse. */
  highlightNonce?: number;
  /** False when hidden by another panel tab (e.g. Insights). */
  isActive?: boolean;
  /** Controlled open state for the in-PDF search bar (optional). */
  isSearchOpen?: boolean;
  /** Called when search opens or closes via keyboard shortcuts or close button. */
  onSearchOpenChange?: (open: boolean) => void;
  /** Optional container defining where scoped Ctrl/Cmd+F opens in-PDF search. */
  shortcutScopeRef?: RefObject<HTMLElement | null>;
  /** Document filename used for Copy + Cite formatting. */
  fileName?: string;
  /** Optional reason explaining why Explain/Ask are disabled. */
  aiDisabledReason?: string | null;
  onExplainSelection?: (selection: PassageSelection) => void;
  onAskSelection?: (selection: PassageSelection) => void;
};

const MIN_ZOOM = 0.6;
const MAX_ZOOM = 2.4;
const ZOOM_STEP = 0.2;
const PAGE_GUTTER = 40; // px-5 on both sides
const MAX_PAGE_WIDTH = 980;
const DEFAULT_ASPECT = 1.294; // A4-ish fallback while the document loads.
const SEARCH_DEBOUNCE_MS = 120;
const CITATION_PULSE_MS = 1400;

type PdfDocument = Parameters<
  NonNullable<DocumentProps["onLoadSuccess"]>
>[0];

function isEditableOrDialogTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }

  return Boolean(
    target.closest(
      'input, textarea, select, [contenteditable="true"], [role="dialog"], [role="tablist"]'
    )
  );
}

export function PdfViewer({
  documentId,
  fileUrl,
  page,
  onPageChange,
  onClampPage,
  highlightText = null,
  highlightNonce = 0,
  isActive = true,
  isSearchOpen: controlledSearchOpen,
  onSearchOpenChange,
  shortcutScopeRef,
  fileName = "Document",
  aiDisabledReason = null,
  onExplainSelection,
  onAskSelection,
}: PdfViewerProps) {
  const frameRef = useRef<HTMLDivElement>(null);
  const pageFrameRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const pdfDocRef = useRef<PdfDocument | null>(null);
  const searchRunRef = useRef(0);
  const pendingScrollRef = useRef<"search" | "citation" | null>(null);
  const lastHandledNonceRef = useRef(0);
  const pulseStartTimerRef = useRef<number | null>(null);
  const pulseClearTimerRef = useRef<number | null>(null);
  const onPageChangeRef = useRef(onPageChange);
  const pageRef = useRef(page);
  const numPagesRef = useRef(0);

  const [baseWidth, setBaseWidth] = useState<number | null>(null);
  const [zoom, setZoom] = useState(1);
  const [numPages, setNumPages] = useState(0);
  const [aspect, setAspect] = useState(DEFAULT_ASPECT);
  const [renderedToken, setRenderedToken] = useState<string | null>(null);
  const [textLayerVersion, setTextLayerVersion] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [loadedPdf, setLoadedPdf] = useState<{
    token: string;
    data: ArrayBuffer;
  } | null>(null);

  const [internalSearchOpen, setInternalSearchOpen] = useState(false);
  const isSearchOpen = controlledSearchOpen ?? internalSearchOpen;
  const isSearchControlled = controlledSearchOpen !== undefined;
  const setSearchOpen = useCallback(
    (open: boolean) => {
      if (!isSearchControlled) {
        setInternalSearchOpen(open);
      }
      onSearchOpenChange?.(open);
    },
    [isSearchControlled, onSearchOpenChange]
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [searchState, setSearchState] = useState<{
    query: string;
    matches: PdfSearchMatch[];
    searching: boolean;
    activeIndex: number;
  }>({
    query: "",
    matches: [],
    searching: false,
    activeIndex: 0,
  });
  const [pulseNonce, setPulseNonce] = useState<number | null>(null);

  const renderToken = `${fileUrl}-${reloadKey}`;
  const renderTokenRef = useRef(renderToken);

  // Clamp internally as well as in callers so citations pointing past the last
  // page (e.g. hallucinated page numbers or short scanned PDFs) still render
  // the nearest valid page and pulse/highlight instead of stalling blank.
  const effectivePage =
    numPages > 0 ? Math.min(Math.max(1, page), numPages) : Math.max(1, page);

  useEffect(() => {
    onPageChangeRef.current = onPageChange;
    pageRef.current = effectivePage;
    numPagesRef.current = numPages;
    renderTokenRef.current = renderToken;
  }, [effectivePage, numPages, onPageChange, renderToken]);

  // Stable callbacks prevent react-pdf's TextLayer useLayoutEffect from tearing
  // down and re-rendering the text layer (which would wipe highlight <mark>s).
  const handleTextLayerComplete = useCallback(() => {
    setTextLayerVersion((current) => current + 1);
  }, []);

  const handlePageRenderSuccess = useCallback(() => {
    setRenderedToken(renderTokenRef.current);
  }, []);

  // The skeleton state is derived from the identity of the render we are
  // waiting for, instead of being reset from an effect. Changing the document
  // or retrying produces a new token, so the skeleton returns without a
  // setState-in-effect cascade.
  const pdfData = loadedPdf?.token === renderToken ? loadedPdf.data : null;
  const pageReady = renderedToken === renderToken;

  const trimmedQuery = searchQuery.trim();
  const activeMatches =
    isSearchOpen && trimmedQuery && searchState.query === trimmedQuery
      ? searchState.matches
      : [];
  const isSearching =
    isSearchOpen && trimmedQuery
      ? searchState.query !== trimmedQuery || searchState.searching
      : false;
  const clampedActiveIndex =
    activeMatches.length > 0
      ? Math.min(searchState.activeIndex, activeMatches.length - 1)
      : 0;
  const activeMatch = activeMatches[clampedActiveIndex] ?? null;
  const activeIndexInPage =
    activeMatch && activeMatch.page === effectivePage
      ? activeMatch.indexInPage
      : null;

  function clampPage(nextPage: number) {
    if (!numPages) {
      return Math.max(1, nextPage);
    }

    return Math.min(Math.max(1, nextPage), numPages);
  }

  function handlePageInput(raw: string) {
    const parsed = Number.parseInt(raw, 10);

    if (Number.isFinite(parsed)) {
      onPageChange(clampPage(parsed));
    }
  }

  function adjustZoom(delta: number) {
    setZoom((current) =>
      Math.min(
        MAX_ZOOM,
        Math.max(MIN_ZOOM, Number((current + delta).toFixed(2)))
      )
    );
  }

  function closeSearch() {
    searchRunRef.current += 1;
    pendingScrollRef.current = null;
    setSearchOpen(false);
    setSearchQuery("");
    setSearchState({ query: "", matches: [], searching: false, activeIndex: 0 });
    frameRef.current?.focus({ preventScroll: true });
  }

  function handleSearchChange(next: string) {
    setSearchQuery(next);
    if (!next.trim()) {
      searchRunRef.current += 1;
      pendingScrollRef.current = null;
      setSearchState({
        query: "",
        matches: [],
        searching: false,
        activeIndex: 0,
      });
    }
  }

  function stepSearchMatch(delta: 1 | -1) {
    if (activeMatches.length === 0) {
      return;
    }

    const nextIndex =
      (clampedActiveIndex + delta + activeMatches.length) % activeMatches.length;
    const nextMatch = activeMatches[nextIndex];
    pendingScrollRef.current = "search";
    setSearchState((current) => ({ ...current, activeIndex: nextIndex }));

    if (nextMatch && nextMatch.page !== effectivePage) {
      onPageChange(clampPage(nextMatch.page));
    }
  }

  function handleSearchKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter") {
      event.preventDefault();
      stepSearchMatch(event.shiftKey ? -1 : 1);
    } else if (event.key === "Escape") {
      event.preventDefault();
      closeSearch();
    }
  }

  // Fetch/read the bytes from the session cache. Returning to a previously
  // opened document resolves from memory instead of re-downloading and
  // re-parsing through Range requests.
  useEffect(() => {
    let cancelled = false;

    loadPdfData(documentId, fileUrl)
      .then((data) => {
        if (!cancelled) {
          setLoadError(null);
          setLoadedPdf({ token: renderToken, data });
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setRenderedToken(null);
          setLoadError(
            error instanceof Error
              ? error.message
              : "Could not load the PDF."
          );
        }
      });

    return () => {
      cancelled = true;
    };
  }, [documentId, fileUrl, reloadKey, renderToken]);

  useLayoutEffect(() => {
    const frame = frameRef.current;

    if (!frame) {
      return;
    }

    let raf = 0;

    const measure = () => {
      const measured = frame.clientWidth;

      if (measured < 240) {
        return;
      }

      const next = Math.min(measured - PAGE_GUTTER, MAX_PAGE_WIDTH);

      // Only react to real layout changes; sub-pixel churn would redraw the
      // canvas and read as a flicker.
      setBaseWidth((current) =>
        current === null || Math.abs(current - next) >= 2 ? next : current
      );
    };

    measure();

    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measure);
    });
    observer.observe(frame);

    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, []);

  // Incremental, cancellable in-PDF search powered by the already-parsed
  // PDFDocumentProxy. Pages are extracted lazily and cached per document.
  useEffect(() => {
    if (!isSearchOpen || !trimmedQuery || !pdfDocRef.current || numPages === 0) {
      return;
    }

    const pdfDoc = pdfDocRef.current;
    const runId = searchRunRef.current + 1;
    searchRunRef.current = runId;
    let jumpedForQuery = false;

    const timer = window.setTimeout(() => {
      if (searchRunRef.current !== runId) {
        return;
      }

      setSearchState({
        query: trimmedQuery,
        matches: [],
        searching: true,
        activeIndex: 0,
      });

      void searchPdfDocument({
        pdfDoc,
        documentId,
        query: trimmedQuery,
        cache: sharedPdfTextCache,
        isCancelled: () => searchRunRef.current !== runId,
        onProgress: (matches, done) => {
          if (searchRunRef.current !== runId) {
            return;
          }

          setSearchState((current) => ({
            query: trimmedQuery,
            matches,
            searching: !done,
            activeIndex:
              current.query === trimmedQuery && matches.length > 0
                ? Math.min(current.activeIndex, matches.length - 1)
                : 0,
          }));

          if (!jumpedForQuery && matches.length > 0) {
            jumpedForQuery = true;
            pendingScrollRef.current = "search";
            const firstMatch = matches[0];
            if (firstMatch.page !== pageRef.current) {
              onPageChangeRef.current(
                Math.min(Math.max(1, firstMatch.page), numPagesRef.current || firstMatch.page)
              );
            }
          }
        },
      });
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      if (searchRunRef.current === runId) {
        searchRunRef.current += 1;
      }
    };
  }, [documentId, isSearchOpen, numPages, trimmedQuery]);

  useEffect(() => {
    return () => {
      if (pulseStartTimerRef.current !== null) {
        window.clearTimeout(pulseStartTimerRef.current);
      }
      if (pulseClearTimerRef.current !== null) {
        window.clearTimeout(pulseClearTimerRef.current);
      }
    };
  }, []);

  // Apply search + citation highlights directly onto the rendered `.textLayer`.
  // Checks `data-page-number` on the rendered `.react-pdf__Page` so page jumps
  // never evaluate against the outgoing page's stale text layer, and re-runs
  // on every text-layer completion (zoom, resize, page change).
  useEffect(() => {
    const isNewCitation =
      highlightNonce > 0 && highlightNonce !== lastHandledNonceRef.current;

    if (isNewCitation) {
      pendingScrollRef.current = "citation";
    }

    const layer = pageFrameRef.current?.querySelector<HTMLElement>(".textLayer");
    const pageElement = layer?.closest<HTMLElement>("[data-page-number]");
    const renderedPage = pageElement
      ? Number.parseInt(pageElement.dataset.pageNumber ?? "", 10)
      : NaN;

    if (!layer || renderedPage !== effectivePage) {
      return;
    }

    const activeQuery = isSearchOpen && trimmedQuery ? trimmedQuery : null;
    const { target, citationMatched } = highlightPdfTextLayer(layer, {
      query: activeQuery,
      activeIndexInPage,
      citationText: highlightText,
    });

    if (isNewCitation) {
      lastHandledNonceRef.current = highlightNonce;
      if (!citationMatched) {
        const nonce = highlightNonce;
        if (pulseStartTimerRef.current !== null) {
          window.clearTimeout(pulseStartTimerRef.current);
        }
        if (pulseClearTimerRef.current !== null) {
          window.clearTimeout(pulseClearTimerRef.current);
        }
        pulseStartTimerRef.current = window.setTimeout(() => {
          pulseStartTimerRef.current = null;
          setPulseNonce(nonce);
          pulseClearTimerRef.current = window.setTimeout(() => {
            pulseClearTimerRef.current = null;
            setPulseNonce((current) => (current === nonce ? null : current));
          }, CITATION_PULSE_MS);
        }, 0);
      }
    }

    const pending = pendingScrollRef.current;
    if (
      target &&
      ((pending === "search" && activeIndexInPage !== null) ||
        (pending === "citation" && citationMatched))
    ) {
      pendingScrollRef.current = null;
      scrollHighlightIntoViewport(viewportRef.current, target);
    }
  }, [
    activeIndexInPage,
    effectivePage,
    highlightNonce,
    highlightText,
    isSearchOpen,
    textLayerVersion,
    trimmedQuery,
  ]);

  // Focus/select the search input whenever search opens (header button or Ctrl/Cmd+F),
  // and clear stale query state when closed externally.
  const prevSearchOpenRef = useRef(isSearchOpen);
  useEffect(() => {
    const wasOpen = prevSearchOpenRef.current;
    prevSearchOpenRef.current = isSearchOpen;

    if (isSearchOpen && !wasOpen) {
      const raf = requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
      return () => cancelAnimationFrame(raf);
    }

    if (!isSearchOpen && wasOpen) {
      searchRunRef.current += 1;
      pendingScrollRef.current = null;
    }
  }, [isSearchOpen]);

  // Scoped keyboard shortcuts: Ctrl/Cmd+F only when focus is inside the PDF
  // pane (never hijacks browser find in the chat stream); ArrowLeft/ArrowRight
  // for page navigation when visible and not typing in an input/dialog.
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      const frame = frameRef.current;
      const scope = shortcutScopeRef?.current ?? frame;
      if (!isActive || !frame || !scope || frame.getClientRects().length === 0) {
        return;
      }

      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "f"
      ) {
        const focusedInside =
          scope.contains(document.activeElement) ||
          (event.target instanceof Node && scope.contains(event.target));
        if (focusedInside) {
          event.preventDefault();
          setSearchOpen(true);
          requestAnimationFrame(() => {
            searchInputRef.current?.focus();
            searchInputRef.current?.select();
          });
        }
        return;
      }

      if (
        event.key === "Escape" &&
        isSearchOpen &&
        event.target instanceof Node &&
        scope.contains(event.target)
      ) {
        event.preventDefault();
        searchRunRef.current += 1;
        pendingScrollRef.current = null;
        setSearchOpen(false);
        setSearchQuery("");
        setSearchState({ query: "", matches: [], searching: false, activeIndex: 0 });
        frame.focus({ preventScroll: true });
        return;
      }

      if (
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey ||
        isEditableOrDialogTarget(event.target) ||
        document.querySelector('[role="dialog"]')
      ) {
        return;
      }

      const total = numPagesRef.current;
      if (total <= 1) {
        return;
      }

      if (event.key === "ArrowLeft" && pageRef.current > 1) {
        event.preventDefault();
        onPageChangeRef.current(pageRef.current - 1);
      } else if (event.key === "ArrowRight" && pageRef.current < total) {
        event.preventDefault();
        onPageChangeRef.current(pageRef.current + 1);
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isActive, isSearchOpen, setSearchOpen, shortcutScopeRef]);

  async function handleLoadSuccess(pdf: PdfDocument) {
    pdfDocRef.current = pdf;
    setNumPages(pdf.numPages);
    setLoadError(null);

    try {
      const firstPage = await pdf.getPage(1);
      const viewport = firstPage.getViewport({ scale: 1 });

      if (viewport.width > 0) {
        setAspect(viewport.height / viewport.width);
      }
    } catch {
      // Cosmetic only: keep the A4 fallback.
    }

    if (page > pdf.numPages) {
      if (onClampPage) {
        onClampPage(pdf.numPages);
      } else {
        onPageChange(pdf.numPages);
      }
    }
  }

  const pageWidth = Math.round((baseWidth ?? 0) * zoom);
  const pageHeight = Math.round(pageWidth * aspect);
  const showCitationPulse = pulseNonce !== null && pulseNonce === highlightNonce;
  const searchCountLabel = !trimmedQuery
    ? ""
    : isSearching && activeMatches.length === 0
      ? "…"
      : activeMatches.length === 0
        ? "0 / 0"
        : `${clampedActiveIndex + 1} / ${activeMatches.length}${
            activeMatches.length >= MAX_TOTAL_MATCHES ? "+" : ""
          }`;

  return (
    <div
      ref={frameRef}
      tabIndex={-1}
      className="relative flex h-full min-h-0 w-full min-w-0 flex-1 flex-col outline-none"
    >
      {isSearchOpen && !loadError ? (
        <div
          role="search"
          aria-label="Search inside PDF"
          className="flex h-11 shrink-0 items-center gap-1.5 border-b border-border/80 bg-background px-3"
        >
          <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg border border-border-strong bg-secondary/45 px-2.5 transition-colors focus-within:border-evidence/50 focus-within:bg-background">
            <Search className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(event) => handleSearchChange(event.target.value)}
              onKeyDown={handleSearchKeyDown}
              placeholder="Find in PDF…"
              aria-label="Search text in PDF"
              className="h-full min-w-0 flex-1 bg-transparent text-[12.5px] text-foreground placeholder:text-muted-foreground/75 outline-none"
            />

            {searchCountLabel ? (
              <span
                aria-live="polite"
                data-pdf-search-count
                className={cn(
                  "shrink-0 rounded px-1.5 py-0.5 font-mono text-[11px] leading-none tabular-nums",
                  activeMatches.length > 0
                    ? "bg-background/85 text-foreground/85"
                    : "text-muted-foreground"
                )}
              >
                {searchCountLabel}
              </span>
            ) : (
              <kbd className="hidden shrink-0 items-center rounded border border-border bg-background/80 px-1 py-0.5 font-mono text-[10px] leading-none text-muted-foreground @[380px]/panel:inline-flex">
                Esc
              </kbd>
            )}
          </div>

          <button
            type="button"
            onClick={() => stepSearchMatch(-1)}
            disabled={activeMatches.length === 0}
            aria-label="Previous match"
            title="Previous match (Shift+Enter)"
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:pointer-events-none disabled:opacity-30"
          >
            <ChevronUp className="size-3.5" />
          </button>

          <button
            type="button"
            onClick={() => stepSearchMatch(1)}
            disabled={activeMatches.length === 0}
            aria-label="Next match"
            title="Next match (Enter)"
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:pointer-events-none disabled:opacity-30"
          >
            <ChevronDown className="size-3.5" />
          </button>

          <button
            type="button"
            onClick={closeSearch}
            aria-label="Close search"
            title="Close search (Esc)"
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        </div>
      ) : null}

      {loadError ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <p className="text-[13.5px] font-medium text-foreground">Could not render the PDF</p>
          <p className="max-w-sm text-[12px] leading-5 text-muted-foreground">
            {loadError}
          </p>
          <button
            type="button"
            onClick={() => {
              pdfDocRef.current = null;
              invalidatePdfCache(documentId);
              sharedPdfTextCache.invalidate(documentId);
              setLoadError(null);
              setReloadKey((current) => current + 1);
            }}
            className="mt-1 rounded-lg border border-border-strong bg-card px-3 py-1.5 text-[12.5px] font-medium text-foreground transition-colors hover:bg-secondary"
          >
            Try again
          </button>
        </div>
      ) : (
        <ScrollArea
          className="flex-1"
          viewportClassName="overflow-auto"
          viewportRef={viewportRef}
        >
          {baseWidth === null ? (
            <div className="h-full" />
          ) : (
            <div className="flex justify-center px-5 py-6">
              <div
                ref={pageFrameRef}
                className="relative shrink-0"
                style={{ width: pageWidth, minHeight: pageHeight }}
                data-pdf-page-frame
                data-citation-pulse={showCitationPulse ? "true" : undefined}
              >
                {/*
                 * The skeleton sits on top of the page until the canvas has
                 * actually painted. The page is never faded in and the
                 * skeleton is removed in one step, so there is no flash of a
                 * white or default-sized canvas.
                 */}
                {!pageReady ? (
                  <div
                    aria-hidden
                    className="absolute inset-x-0 top-0 z-10 flex items-center justify-center bg-muted/50"
                    style={{ height: pageHeight }}
                  >
                    <LoaderCircle className="size-5 animate-spin text-muted-foreground/60" />
                  </div>
                ) : null}

                {pdfData ? (
                  <Document
                    key={`${fileUrl}-${reloadKey}`}
                    file={pdfData}
                    suspense={false}
                    externalLinkTarget="_blank"
                    externalLinkRel="noopener noreferrer"
                    onItemClick={({ pageNumber }) => {
                      if (pageNumber) {
                        onPageChange(clampPage(pageNumber));
                      }
                    }}
                    onLoadSuccess={handleLoadSuccess}
                    onLoadError={(error) => {
                      pdfDocRef.current = null;
                      setRenderedToken(null);
                      invalidatePdfCache(documentId);
                      sharedPdfTextCache.invalidate(documentId);
                      setLoadError(error.message);
                    }}
                    loading={<span />}
                    error={<span />}
                    className="block"
                  >
                    <Page
                      pageNumber={effectivePage}
                      width={pageWidth}
                      suspense={false}
                      renderTextLayer={true}
                      renderAnnotationLayer={true}
                      onRenderSuccess={handlePageRenderSuccess}
                      onRenderTextLayerSuccess={handleTextLayerComplete}
                      onRenderTextLayerError={handleTextLayerComplete}
                      className="block overflow-hidden rounded-md border border-border bg-white shadow-paper"
                    />
                  </Document>
                ) : null}
              </div>
            </div>
          )}
        </ScrollArea>
      )}

      {!loadError ? (
        <SelectionToolbar
          containerRef={pageFrameRef}
          positionRef={frameRef}
          scrollContainerRef={viewportRef}
          fileName={fileName}
          sourceKind="pdf"
          page={effectivePage}
          isActive={isActive}
          aiDisabledReason={aiDisabledReason}
          dockOffsetClass="bottom-14"
          onExplain={onExplainSelection}
          onAsk={onAskSelection}
        />
      ) : null}

      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-t border-border/80 bg-background px-3">
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => onPageChange(clampPage(effectivePage - 1))}
            disabled={effectivePage <= 1}
            aria-label="Previous page"
            className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:pointer-events-none disabled:opacity-30"
          >
            <ChevronLeft className="size-3.5" />
          </button>

          <div className="flex items-center text-[12px] text-muted-foreground">
            <input
              type="number"
              min={1}
              max={numPages || undefined}
              value={effectivePage}
              onChange={(event) => handlePageInput(event.target.value)}
              aria-label="Page number"
              className="h-7 w-9 rounded-md bg-transparent text-center font-mono text-[12px] tabular-nums text-foreground [appearance:textfield] hover:bg-secondary focus:bg-secondary [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
            />
            <span className="px-0.5 font-mono text-[12px] tabular-nums">/ {numPages || "–"}</span>
          </div>

          <button
            type="button"
            onClick={() => onPageChange(clampPage(effectivePage + 1))}
            disabled={!numPages || effectivePage >= numPages}
            aria-label="Next page"
            className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:pointer-events-none disabled:opacity-30"
          >
            <ChevronRight className="size-3.5" />
          </button>
        </div>

        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => adjustZoom(-ZOOM_STEP)}
            disabled={zoom <= MIN_ZOOM}
            aria-label="Zoom out"
            className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:pointer-events-none disabled:opacity-30"
          >
            <Minus className="size-3.5" />
          </button>

          <button
            type="button"
            onClick={() => setZoom(1)}
            aria-label="Reset zoom"
            className="h-7 min-w-11 rounded-md px-1.5 font-mono text-[11px] tabular-nums text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
          >
            {Math.round(zoom * 100)}%
          </button>

          <button
            type="button"
            onClick={() => adjustZoom(ZOOM_STEP)}
            disabled={zoom >= MAX_ZOOM}
            aria-label="Zoom in"
            className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:pointer-events-none disabled:opacity-30"
          >
            <Plus className="size-3.5" />
          </button>

          <a
            href={fileUrl}
            target="_blank"
            rel="noreferrer"
            aria-label="Open PDF in a new tab"
            className="ml-1 flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
          >
            <ExternalLink className="size-3.5" />
          </a>
        </div>
      </div>
    </div>
  );
}
