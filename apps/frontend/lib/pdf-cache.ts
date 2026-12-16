/**
 * Session cache of fetched PDF bytes keyed by document id. Documents are
 * immutable, so a document fetched once can be reopened instantly without
 * another network round-trip or Range-request burst. The array browser cache
 * is kept small (most recently opened PDFs) to bound memory.
 */
const MAX_CACHED_PDFS = 4;
const pdfCache = new Map<string, Promise<ArrayBuffer>>();

function trimCache() {
  while (pdfCache.size > MAX_CACHED_PDFS) {
    const oldest = pdfCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    pdfCache.delete(oldest);
  }
}

function loadPdfBuffer(
  documentId: string,
  fileUrl: string
): Promise<ArrayBuffer> {
  const existing = pdfCache.get(documentId);
  if (existing) {
    // Refresh recency so the document just revisited is kept.
    pdfCache.delete(documentId);
    pdfCache.set(documentId, existing);
    return existing;
  }

  const entry: { promise?: Promise<ArrayBuffer> } = {};
  const promise = fetch(fileUrl)
    .then(async (response) => {
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          detail?: string;
        } | null;
        throw new Error(body?.detail ?? "Could not load the PDF.");
      }
      return response.arrayBuffer();
    })
    .catch((error) => {
      if (entry.promise && pdfCache.get(documentId) === entry.promise) {
        pdfCache.delete(documentId);
      }
      throw error;
    });

  entry.promise = promise;
  pdfCache.set(documentId, promise);
  trimCache();
  return promise;
}

/** Warm the cache while the user is switching to a document. */
export function prefetchPdf(documentId: string, fileUrl: string): void {
  if (pdfCache.has(documentId)) {
    return;
  }
  void loadPdfBuffer(documentId, fileUrl).catch(() => undefined);
}

/**
 * Return a private copy so PDF.js can transfer/detach its buffer without
 * corrupting the cached bytes for the next visit.
 */
export function loadPdfData(
  documentId: string,
  fileUrl: string
): Promise<ArrayBuffer> {
  return loadPdfBuffer(documentId, fileUrl).then((buffer) => buffer.slice(0));
}

export function invalidatePdfCache(documentId: string): void {
  pdfCache.delete(documentId);
}
