/**
 * Pure text normalization, incremental PDF search, and DOM text-layer
 * highlight helpers for `PdfViewer`.
 *
 * Kept free of React and PDF.js imports so normalization/matching logic can be
 * unit tested directly in Node and reused later by F02 (citation snippets) and
 * F03 (select-to-ask).
 */

export type PdfHitKind = "search" | "search-active" | "citation";

export type NormalizedText = {
  /** Lower-cased, NFKC-normalized text with collapsed whitespace. */
  text: string;
  /** Inclusive raw start index for each character in `text`. */
  startMap: number[];
  /** Exclusive raw end index for each character in `text`. */
  endMap: number[];
};

export type TextMatchRange = {
  /** Inclusive start index in normalized text. */
  start: number;
  /** Exclusive end index in normalized text. */
  end: number;
};

export type PdfSearchMatch = {
  /** 1-based page number. */
  page: number;
  /** 0-based index of this match within its page's match list. */
  indexInPage: number;
  /** Inclusive start index in normalized page text. */
  start: number;
  /** Exclusive end index in normalized page text. */
  end: number;
};

export type HighlightSpec = TextMatchRange & {
  kind: PdfHitKind;
};

export type PdfTextItemLike = {
  str?: string;
  hasEOL?: boolean;
};

export type PdfPageLike = {
  getTextContent: () => Promise<{ items: ReadonlyArray<PdfTextItemLike | object> }>;
};

export type PdfDocumentLike = {
  numPages: number;
  getPage: (pageNumber: number) => Promise<PdfPageLike>;
};

export const MAX_MATCHES_PER_PAGE = 500;
export const MAX_TOTAL_MATCHES = 2000;
const MAX_CACHED_DOCUMENTS = 4;

const INVISIBLE_CHARS = /[\u00AD\u200B\u200C\u200D\uFEFF]/;
const HYPHEN_CHARS = new Set(["-", "\u2010", "\u2011"]);

function isWhitespace(ch: string): boolean {
  return /\s/.test(ch);
}

function isHorizontalWhitespace(ch: string): boolean {
  return ch !== "\n" && ch !== "\r" && /\s/.test(ch);
}

function isNewline(ch: string): boolean {
  return ch === "\n" || ch === "\r";
}

/**
 * Normalize PDF text for fuzzy-tolerant exact matching while keeping a map back
 * to raw UTF-16 indices:
 * - Drops soft hyphens (`\u00AD`) and zero-width markers.
 * - Joins hyphenated line wraps (`"shared-\nworkspaces"` -> `"sharedworkspaces"`).
 * - Applies NFKC + lowercase so ligatures (`ﬁ`, `ﬂ`, `ﬀ`, `ﬃ`, `ﬄ`) and
 *   non-breaking spaces match plain ASCII queries.
 * - Collapses consecutive whitespace into a single space and trims ends.
 */
export function normalizeWithMap(raw: string): NormalizedText {
  const chars: string[] = [];
  const startMap: number[] = [];
  const endMap: number[] = [];

  let i = 0;
  let pendingSpaceStart = -1;
  let pendingSpaceEnd = -1;

  while (i < raw.length) {
    // Handle surrogate pairs as a single code point when applying NFKC.
    const codePoint = raw.codePointAt(i)!;
    const step = codePoint > 0xffff ? 2 : 1;
    const rawSlice = raw.slice(i, i + step);
    const rawStart = i;
    const rawEnd = i + step;

    if (INVISIBLE_CHARS.test(rawSlice)) {
      if (rawSlice === "\u00AD") {
        let lookahead = rawEnd;
        while (
          lookahead < raw.length &&
          (isHorizontalWhitespace(raw[lookahead]) ||
            INVISIBLE_CHARS.test(raw[lookahead]))
        ) {
          lookahead += 1;
        }
        if (lookahead < raw.length && isNewline(raw[lookahead])) {
          while (
            lookahead < raw.length &&
            (isWhitespace(raw[lookahead]) || INVISIBLE_CHARS.test(raw[lookahead]))
          ) {
            lookahead += 1;
          }
          i = lookahead;
          continue;
        }
      }
      i += step;
      continue;
    }

    // Drop hyphenated line breaks (`"shared-\nworkspaces"` -> `"sharedworkspaces"`).
    if (HYPHEN_CHARS.has(rawSlice)) {
      let lookahead = rawEnd;
      while (
        lookahead < raw.length &&
        (isHorizontalWhitespace(raw[lookahead]) ||
          INVISIBLE_CHARS.test(raw[lookahead]))
      ) {
        lookahead += 1;
      }
      if (lookahead < raw.length && isNewline(raw[lookahead])) {
        while (
          lookahead < raw.length &&
          (isWhitespace(raw[lookahead]) || INVISIBLE_CHARS.test(raw[lookahead]))
        ) {
          lookahead += 1;
        }
        i = lookahead;
        continue;
      }
    }

    const normalized = rawSlice.normalize("NFKC").toLowerCase();

    if (normalized.length > 0 && isWhitespace(normalized)) {
      if (chars.length > 0) {
        if (pendingSpaceStart === -1) {
          pendingSpaceStart = rawStart;
        }
        pendingSpaceEnd = rawEnd;
      }
      i += step;
      continue;
    }

    if (pendingSpaceStart !== -1 && chars.length > 0) {
      chars.push(" ");
      startMap.push(pendingSpaceStart);
      endMap.push(pendingSpaceEnd);
      pendingSpaceStart = -1;
      pendingSpaceEnd = -1;
    }

    for (let j = 0; j < normalized.length; j += 1) {
      chars.push(normalized[j]);
      startMap.push(rawStart);
      endMap.push(rawEnd);
    }

    i += step;
  }

  return {
    text: chars.join(""),
    startMap,
    endMap,
  };
}

export function normalizeQuery(query: string): string {
  return normalizeWithMap(query).text;
}

/**
 * Find non-overlapping normalized ranges matching `query` inside `rawText`.
 */
export function findMatchesInText(
  rawText: string,
  query: string,
  limit = MAX_MATCHES_PER_PAGE
): TextMatchRange[] {
  const normalizedQuery = normalizeQuery(query);
  if (!normalizedQuery || limit <= 0) {
    return [];
  }

  const { text } = normalizeWithMap(rawText);
  return findMatchesInNormalized(text, normalizedQuery, limit);
}

export function findMatchesInNormalized(
  normalizedText: string,
  normalizedQuery: string,
  limit = MAX_MATCHES_PER_PAGE
): TextMatchRange[] {
  if (!normalizedQuery || !normalizedText || limit <= 0) {
    return [];
  }

  const matches: TextMatchRange[] = [];
  let cursor = 0;

  while (matches.length < limit) {
    const idx = normalizedText.indexOf(normalizedQuery, cursor);
    if (idx === -1) {
      break;
    }
    const end = idx + normalizedQuery.length;
    matches.push({ start: idx, end });
    cursor = end;
  }

  return matches;
}

/**
 * Match a citation snippet against normalized page text. Prefers the full
 * snippet, then falls back to a unique >= 6-word anchor if the excerpt carries
 * minor leading/trailing noise from chunking or OCR.
 */
export function findCitationRangeInNormalized(
  normalizedText: string,
  snippet: string | null | undefined
): TextMatchRange | null {
  if (!snippet || !normalizedText) {
    return null;
  }

  const normalizedSnippet = normalizeQuery(snippet);
  if (!normalizedSnippet) {
    return null;
  }

  const exactIdx = normalizedText.indexOf(normalizedSnippet);
  if (exactIdx !== -1) {
    return { start: exactIdx, end: exactIdx + normalizedSnippet.length };
  }

  const words = normalizedSnippet.split(" ").filter(Boolean);
  if (words.length < 6) {
    return null;
  }

  // Try sliding anchors from the front/middle/end of the excerpt; only accept
  // a unique match so we never highlight an unrelated repeated phrase.
  const anchorSizes = [8, 6];
  for (const size of anchorSizes) {
    if (words.length < size) {
      continue;
    }
    const candidateStarts = [
      0,
      Math.max(0, Math.floor((words.length - size) / 2)),
      words.length - size,
    ];
    for (const startWord of candidateStarts) {
      const anchor = words.slice(startWord, startWord + size).join(" ");
      if (anchor.length < 24) {
        continue;
      }
      const firstIdx = normalizedText.indexOf(anchor);
      if (firstIdx !== -1 && normalizedText.indexOf(anchor, firstIdx + 1) === -1) {
        return { start: firstIdx, end: firstIdx + anchor.length };
      }
    }
  }

  return null;
}

/**
 * Convert `page.getTextContent()` items into the same line-break stream that
 * `react-pdf`'s DOM `TextLayer` renders (`<br>` on `hasEOL`).
 */
export function textFromPdfItems(
  items: ReadonlyArray<PdfTextItemLike | object>
): string {
  let out = "";
  for (const item of items) {
    if ("str" in item && typeof item.str === "string") {
      out += item.str;
    }
    if ("hasEOL" in item && item.hasEOL) {
      out += "\n";
    }
  }
  return out;
}

/**
 * Merge overlapping highlight specs in priority order so `<mark>` wrappers are
 * never nested inside each other.
 */
export function resolveNonOverlappingHighlights(
  specs: ReadonlyArray<HighlightSpec>
): HighlightSpec[] {
  const priority: Record<PdfHitKind, number> = {
    "search-active": 3,
    citation: 2,
    search: 1,
  };

  const valid = specs
    .filter((spec) => spec.end > spec.start)
    .sort((a, b) => {
      const pDiff = priority[b.kind] - priority[a.kind];
      if (pDiff !== 0) {
        return pDiff;
      }
      return a.start - b.start;
    });

  const accepted: HighlightSpec[] = [];
  for (const candidate of valid) {
    const overlaps = accepted.some(
      (existing) => candidate.start < existing.end && candidate.end > existing.start
    );
    if (!overlaps) {
      accepted.push(candidate);
    }
  }

  return accepted.sort((a, b) => a.start - b.start);
}

/**
 * Bounded session cache of normalized page text keyed by `(documentId, page)`.
 * Prevents repeatedly calling `page.getTextContent()` while typing in the find
 * bar and keeps memory bounded across document switches.
 */
export class PdfPageTextCache {
  private readonly docs = new Map<string, Map<number, string>>();

  get(documentId: string, pageNumber: number): string | undefined {
    const docCache = this.docs.get(documentId);
    if (!docCache) {
      return undefined;
    }
    // Refresh recency.
    this.docs.delete(documentId);
    this.docs.set(documentId, docCache);
    return docCache.get(pageNumber);
  }

  set(documentId: string, pageNumber: number, rawText: string): void {
    let docCache = this.docs.get(documentId);
    if (!docCache) {
      docCache = new Map<number, string>();
    } else {
      this.docs.delete(documentId);
    }
    docCache.set(pageNumber, rawText);
    this.docs.set(documentId, docCache);

    while (this.docs.size > MAX_CACHED_DOCUMENTS) {
      const oldest = this.docs.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.docs.delete(oldest);
    }
  }

  invalidate(documentId: string): void {
    this.docs.delete(documentId);
  }
}

export const sharedPdfTextCache = new PdfPageTextCache();

export async function getNormalizedPageText(
  pdfDoc: PdfDocumentLike,
  documentId: string,
  pageNumber: number,
  cache: PdfPageTextCache = sharedPdfTextCache
): Promise<string> {
  const cached = cache.get(documentId, pageNumber);
  if (cached !== undefined) {
    return cached;
  }

  const page = await pdfDoc.getPage(pageNumber);
  const content = await page.getTextContent();
  const normalized = normalizeWithMap(textFromPdfItems(content.items)).text;
  cache.set(documentId, pageNumber, normalized);
  return normalized;
}

type SearchOptions = {
  pdfDoc: PdfDocumentLike;
  documentId: string;
  query: string;
  cache?: PdfPageTextCache;
  maxTotalMatches?: number;
  isCancelled: () => boolean;
  onProgress: (matches: PdfSearchMatch[], done: boolean) => void;
};

/**
 * Search a PDF incrementally page-by-page without eagerly loading every page
 * on mount. Yields to the event loop when a chunk exceeds ~12ms so typing and
 * scrolling remain responsive on 150+ page PDFs.
 */
export async function searchPdfDocument({
  pdfDoc,
  documentId,
  query,
  cache = sharedPdfTextCache,
  maxTotalMatches = MAX_TOTAL_MATCHES,
  isCancelled,
  onProgress,
}: SearchOptions): Promise<void> {
  const normalizedQuery = normalizeQuery(query);
  if (!normalizedQuery) {
    onProgress([], true);
    return;
  }

  const allMatches: PdfSearchMatch[] = [];
  let sliceStart = typeof performance !== "undefined" ? performance.now() : 0;

  for (let pageNumber = 1; pageNumber <= pdfDoc.numPages; pageNumber += 1) {
    if (isCancelled()) {
      return;
    }

    let pageText = "";
    try {
      pageText = await getNormalizedPageText(pdfDoc, documentId, pageNumber, cache);
    } catch {
      // Skip pages whose text stream fails to decode (e.g. malformed or image-only).
      continue;
    }

    if (isCancelled()) {
      return;
    }

    const remaining = maxTotalMatches - allMatches.length;
    if (remaining <= 0) {
      break;
    }

    const pageRanges = findMatchesInNormalized(
      pageText,
      normalizedQuery,
      Math.min(MAX_MATCHES_PER_PAGE, remaining)
    );

    if (pageRanges.length > 0) {
      pageRanges.forEach((range, indexInPage) => {
        allMatches.push({
          page: pageNumber,
          indexInPage,
          start: range.start,
          end: range.end,
        });
      });
      onProgress([...allMatches], false);
    }

    const now = typeof performance !== "undefined" ? performance.now() : 0;
    if (now - sliceStart >= 12) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      sliceStart = typeof performance !== "undefined" ? performance.now() : 0;
    }
  }

  if (!isCancelled()) {
    onProgress([...allMatches], true);
  }
}

type TextNodeEntry = {
  node: Text;
  rawStart: number;
  rawEnd: number;
};

function collectTextLayerStream(layer: HTMLElement): {
  raw: string;
  entries: TextNodeEntry[];
} {
  let raw = "";
  const entries: TextNodeEntry[] = [];

  function walk(node: Node) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      const element = node as HTMLElement;
      if (
        element.classList.contains("endOfContent") ||
        element.classList.contains("hiddenCanvasElement")
      ) {
        return;
      }
      if (element.tagName === "BR") {
        raw += "\n";
        return;
      }
      for (let child = element.firstChild; child; child = child.nextSibling) {
        walk(child);
      }
      return;
    }

    if (node.nodeType === Node.TEXT_NODE) {
      const textNode = node as Text;
      const value = textNode.nodeValue ?? "";
      if (!value) {
        return;
      }
      const rawStart = raw.length;
      raw += value;
      entries.push({ node: textNode, rawStart, rawEnd: raw.length });
    }
  }

  walk(layer);
  return { raw, entries };
}

/**
 * Remove any previously wrapped `<mark data-pdf-hit>` elements and merge
 * adjacent text nodes back to their original DOM structure.
 */
export function clearTextHighlights(layer: HTMLElement): void {
  const marks = layer.querySelectorAll("mark[data-pdf-hit]");
  if (marks.length === 0) {
    return;
  }

  const parents = new Set<Node>();
  marks.forEach((mark) => {
    const parent = mark.parentNode;
    if (!parent) {
      return;
    }
    parents.add(parent);
    while (mark.firstChild) {
      parent.insertBefore(mark.firstChild, mark);
    }
    parent.removeChild(mark);
  });

  parents.forEach((parent) => {
    parent.normalize();
  });
}

/**
 * Apply highlight `<mark>` wrappers inside a rendered `react-pdf` `.textLayer`.
 * Returns the preferred target element to scroll into view (active search hit
 * first, otherwise citation hit).
 */
export function applyTextHighlights(
  layer: HTMLElement,
  specs: ReadonlyArray<HighlightSpec>
): HTMLElement | null {
  clearTextHighlights(layer);

  const merged = resolveNonOverlappingHighlights(specs);
  if (merged.length === 0) {
    return null;
  }

  const { raw, entries } = collectTextLayerStream(layer);
  if (!raw || entries.length === 0) {
    return null;
  }

  const { text: normalizedText, startMap, endMap } = normalizeWithMap(raw);
  if (!normalizedText) {
    return null;
  }

  type NodeSlice = { start: number; end: number; kind: PdfHitKind };
  const editsByNode = new Map<Text, NodeSlice[]>();

  for (const spec of merged) {
    if (spec.start < 0 || spec.end > normalizedText.length || spec.end <= spec.start) {
      continue;
    }
    const rawStart = startMap[spec.start];
    const rawEnd = endMap[spec.end - 1];
    if (rawStart === undefined || rawEnd === undefined || rawEnd <= rawStart) {
      continue;
    }

    for (const entry of entries) {
      if (entry.rawEnd <= rawStart) {
        continue;
      }
      if (entry.rawStart >= rawEnd) {
        break;
      }
      const localStart = Math.max(0, rawStart - entry.rawStart);
      const localEnd = Math.min(entry.rawEnd - entry.rawStart, rawEnd - entry.rawStart);
      if (localEnd <= localStart) {
        continue;
      }
      const list = editsByNode.get(entry.node) ?? [];
      list.push({ start: localStart, end: localEnd, kind: spec.kind });
      editsByNode.set(entry.node, list);
    }
  }

  let firstActiveSearch: HTMLElement | null = null;
  let firstCitation: HTMLElement | null = null;

  for (const entry of entries) {
    const slices = editsByNode.get(entry.node);
    if (!slices || slices.length === 0) {
      continue;
    }

    // Apply splits from right to left so earlier offsets remain valid.
    const ordered = [...slices].sort((a, b) => b.start - a.start);
    const created: Array<{ el: HTMLElement; kind: PdfHitKind; start: number }> = [];

    for (const slice of ordered) {
      const value = entry.node.nodeValue ?? "";
      if (slice.end < value.length) {
        entry.node.splitText(slice.end);
      }
      const targetNode =
        slice.start > 0 ? entry.node.splitText(slice.start) : entry.node;
      const mark = document.createElement("mark");
      mark.dataset.pdfHit = slice.kind;
      const parent = targetNode.parentNode;
      if (!parent) {
        continue;
      }
      parent.insertBefore(mark, targetNode);
      mark.appendChild(targetNode);
      created.push({ el: mark, kind: slice.kind, start: slice.start });
    }

    // Record the earliest element in reading order for scrolling.
    created.sort((a, b) => a.start - b.start);
    for (const item of created) {
      if (item.kind === "search-active" && !firstActiveSearch) {
        firstActiveSearch = item.el;
      } else if (item.kind === "citation" && !firstCitation) {
        firstCitation = item.el;
      }
    }
  }

  return firstActiveSearch ?? firstCitation;
}

export type TextLayerHighlightOptions = {
  /** Active in-PDF search query (empty/null clears search marks). */
  query?: string | null;
  /** 0-based index of the active search hit on this page, if any. */
  activeIndexInPage?: number | null;
  /** Citation excerpt to highlight on this page (populated by F02 or callers). */
  citationText?: string | null;
};

/**
 * Compute and apply search + citation highlights directly against the rendered
 * `.textLayer` DOM so offsets stay exact even if a PDF's marked-content stream
 * differs slightly from `page.getTextContent()`.
 */
export function highlightPdfTextLayer(
  layer: HTMLElement,
  { query, activeIndexInPage, citationText }: TextLayerHighlightOptions
): { target: HTMLElement | null; searchHits: number; citationMatched: boolean } {
  clearTextHighlights(layer);

  const normalizedQuery = query ? normalizeQuery(query) : "";
  const hasCitation = Boolean(citationText && normalizeQuery(citationText));
  if (!normalizedQuery && !hasCitation) {
    return { target: null, searchHits: 0, citationMatched: false };
  }

  const { raw } = collectTextLayerStream(layer);
  if (!raw) {
    return { target: null, searchHits: 0, citationMatched: false };
  }

  const { text: normalizedText } = normalizeWithMap(raw);
  const specs: HighlightSpec[] = [];

  let searchHits = 0;
  if (normalizedQuery) {
    const ranges = findMatchesInNormalized(normalizedText, normalizedQuery);
    searchHits = ranges.length;
    ranges.forEach((range, index) => {
      specs.push({
        start: range.start,
        end: range.end,
        kind: index === activeIndexInPage ? "search-active" : "search",
      });
    });
  }

  let citationMatched = false;
  if (hasCitation) {
    const citationRange = findCitationRangeInNormalized(
      normalizedText,
      citationText
    );
    if (citationRange) {
      citationMatched = true;
      specs.push({
        start: citationRange.start,
        end: citationRange.end,
        kind: "citation",
      });
    }
  }

  if (specs.length === 0) {
    return { target: null, searchHits, citationMatched };
  }

  const target = applyTextHighlights(layer, specs);
  return { target, searchHits, citationMatched };
}

/**
 * Scroll a highlighted element into view inside `ScrollArea`'s viewport without
 * scrolling the outer document window.
 */
export function scrollHighlightIntoViewport(
  viewport: HTMLElement | null,
  target: HTMLElement | null,
  padding = 48
): void {
  if (!viewport || !target) {
    return;
  }

  const viewportRect = viewport.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();

  const relTop = targetRect.top - viewportRect.top + viewport.scrollTop;
  const relBottom = relTop + targetRect.height;
  const viewTop = viewport.scrollTop;
  const viewBottom = viewTop + viewport.clientHeight;

  let nextTop = viewTop;
  if (relTop < viewTop + padding || relBottom > viewBottom - padding) {
    nextTop = Math.max(0, relTop - viewport.clientHeight / 2 + targetRect.height / 2);
  }

  const relLeft = targetRect.left - viewportRect.left + viewport.scrollLeft;
  const relRight = relLeft + targetRect.width;
  const viewLeft = viewport.scrollLeft;
  const viewRight = viewLeft + viewport.clientWidth;

  let nextLeft = viewLeft;
  if (relLeft < viewLeft + padding || relRight > viewRight - padding) {
    nextLeft = Math.max(0, relLeft - viewport.clientWidth / 2 + targetRect.width / 2);
  }

  if (nextTop !== viewTop || nextLeft !== viewLeft) {
    viewport.scrollTo({ top: nextTop, left: nextLeft, behavior: "smooth" });
  }
}
