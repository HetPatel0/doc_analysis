import assert from "node:assert/strict";
import test from "node:test";

import {
  PdfPageTextCache,
  findCitationRangeInNormalized,
  findMatchesInText,
  normalizeWithMap,
  resolveNonOverlappingHighlights,
  searchPdfDocument,
  textFromPdfItems,
} from "./pdf-highlight.ts";

test("normalizeWithMap folds ligatures, soft hyphens, and whitespace with exact raw offsets", () => {
  const raw = "  Efﬁciency\u00AD of\nﬂow\u00A0and  shared-\nworkspaces  ";
  const normalized = normalizeWithMap(raw);

  assert.equal(normalized.text, "efficiency of flow and sharedworkspaces");

  const effIdx = normalized.text.indexOf("efficiency");
  assert.equal(
    raw.slice(
      normalized.startMap[effIdx],
      normalized.endMap[effIdx + "efficiency".length - 1]
    ),
    "Efﬁciency"
  );

  const flowIdx = normalized.text.indexOf("flow");
  assert.equal(
    raw.slice(
      normalized.startMap[flowIdx],
      normalized.endMap[flowIdx + "flow".length - 1]
    ),
    "ﬂow"
  );

  const sharedIdx = normalized.text.indexOf("sharedworkspaces");
  assert.equal(
    raw.slice(
      normalized.startMap[sharedIdx],
      normalized.endMap[sharedIdx + "sharedworkspaces".length - 1]
    ),
    "shared-\nworkspaces"
  );
});

test("normalizeWithMap joins soft-hyphenated line breaks", () => {
  const normalized = normalizeWithMap("docu\u00AD\nment verification");
  assert.equal(normalized.text, "document verification");
});

test("findMatchesInText handles ligatures, hyphenated wraps, and limits", () => {
  const raw =
    "Hybrid retrieval improves efﬁciency in shared-\nworkspaces. Efficiency matters.";
  const matches = findMatchesInText(raw, "efficiency");
  assert.equal(matches.length, 2);

  const wrapMatches = findMatchesInText(raw, "sharedworkspaces");
  assert.equal(wrapMatches.length, 1);

  const capped = findMatchesInText("aa aa aa aa", "aa", 2);
  assert.equal(capped.length, 2);
});

test("findCitationRangeInNormalized matches exact text and unique 6-word anchors", () => {
  const text =
    "the system uses hybrid retrieval with reciprocal rank fusion across dense and lexical channels for high recall";

  const exact = findCitationRangeInNormalized(text, "Reciprocal rank fusion");
  assert.ok(exact);
  assert.equal(text.slice(exact.start, exact.end), "reciprocal rank fusion");

  const noisy =
    "prefix noise hybrid retrieval with reciprocal rank fusion across dense suffix mismatch";
  const anchor = findCitationRangeInNormalized(text, noisy);
  assert.ok(anchor);
  assert.ok(text.slice(anchor.start, anchor.end).includes("reciprocal rank fusion"));

  const repeated =
    "alpha beta gamma delta epsilon zeta one alpha beta gamma delta epsilon zeta two";
  const ambiguous = findCitationRangeInNormalized(
    repeated,
    "alpha beta gamma delta epsilon zeta three"
  );
  assert.equal(ambiguous, null);

  assert.equal(findCitationRangeInNormalized(text, "not present"), null);
});

test("resolveNonOverlappingHighlights respects priority order", () => {
  const resolved = resolveNonOverlappingHighlights([
    { start: 0, end: 10, kind: "search" },
    { start: 2, end: 8, kind: "citation" },
    { start: 4, end: 6, kind: "search-active" },
    { start: 12, end: 16, kind: "search" },
  ]);

  assert.deepEqual(resolved, [
    { start: 4, end: 6, kind: "search-active" },
    { start: 12, end: 16, kind: "search" },
  ]);
});

test("PdfPageTextCache bounds documents to 4 entries and supports invalidation", () => {
  const cache = new PdfPageTextCache();
  for (let i = 1; i <= 5; i += 1) {
    cache.set(`doc-${i}`, 1, `page ${i}`);
  }
  assert.equal(cache.get("doc-1", 1), undefined);
  assert.equal(cache.get("doc-5", 1), "page 5");

  cache.invalidate("doc-5");
  assert.equal(cache.get("doc-5", 1), undefined);
});

test("searchPdfDocument streams matches across pages, skips bad pages, and honors cancellation", async () => {
  const pages = {
    1: [{ str: "First page with hybrid", hasEOL: true }, { str: "search.", hasEOL: false }],
    2: null, // simulated decode failure
    3: [{ str: "Third page mentions HYBRID retrieval.", hasEOL: false }],
  };
  const pdfDoc = {
    numPages: 3,
    async getPage(pageNumber) {
      if (pages[pageNumber] === null) {
        throw new Error("corrupt text stream");
      }
      return {
        async getTextContent() {
          return { items: pages[pageNumber] };
        },
      };
    },
  };

  assert.equal(textFromPdfItems(pages[1]), "First page with hybrid\nsearch.");

  const cache = new PdfPageTextCache();
  const events = [];
  await searchPdfDocument({
    pdfDoc,
    documentId: "doc-test",
    query: "hybrid",
    cache,
    isCancelled: () => false,
    onProgress: (matches, done) => events.push({ count: matches.length, done }),
  });

  assert.deepEqual(events.at(-1), { count: 2, done: true });

  // Cancellation stops before reporting later matches.
  let cancelled = false;
  const cancelledEvents = [];
  await searchPdfDocument({
    pdfDoc,
    documentId: "doc-cancel",
    query: "hybrid",
    cache,
    isCancelled: () => cancelled,
    onProgress: (matches, done) => {
      cancelledEvents.push({ count: matches.length, done });
      cancelled = true;
    },
  });
  assert.deepEqual(cancelledEvents, [{ count: 1, done: false }]);
});
