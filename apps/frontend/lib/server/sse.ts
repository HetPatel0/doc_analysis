import { citationsFromSources, sanitizeCitations } from "@/lib/citations";
import type { CitationRecord } from "@/lib/db/schema";

const MAX_PERSISTED_CHARS = 20000;

/**
 * Tee an SSE byte stream from the backend, collecting `event: sources` and
 * `event: token` payloads and persisting the assembled assistant reply (with
 * structured citations) when the stream finishes or is cancelled by the client.
 */
export function teeAssistantStream(
  source: ReadableStream<Uint8Array>,
  onComplete: (content: string, citations: CitationRecord[]) => Promise<void>
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  let pending = "";
  let assistantText = "";
  let capturedCitations: CitationRecord[] = [];
  let persisted = false;

  function consume(text: string) {
    pending += text;
    let boundary = pending.indexOf("\n\n");

    while (boundary !== -1) {
      const block = pending.slice(0, boundary);
      pending = pending.slice(boundary + 2);

      const event = /^event:\s*(.+)$/m.exec(block)?.[1]?.trim();
      const data = /^data:\s*(.+)$/m.exec(block)?.[1];
      if (!data) {
        boundary = pending.indexOf("\n\n");
        continue;
      }

      if (event === "sources") {
        try {
          const parsed = JSON.parse(data) as {
            sources?: unknown;
            citations?: unknown;
          };
          const structured = sanitizeCitations(parsed.citations);
          if (structured.length > 0) {
            capturedCitations = structured;
          } else if (Array.isArray(parsed.sources)) {
            const labels = parsed.sources.filter(
              (item): item is string => typeof item === "string"
            );
            capturedCitations = citationsFromSources(labels);
          }
        } catch {
          // Ignore malformed frames; the raw stream still reaches the client.
        }
      } else if (event === "token") {
        try {
          const parsed = JSON.parse(data) as { token?: string };
          if (typeof parsed.token === "string") {
            assistantText += parsed.token;
          }
        } catch {
          // Ignore malformed frames; the raw stream still reaches the client.
        }
      }

      boundary = pending.indexOf("\n\n");
    }
  }

  async function finalize() {
    if (persisted) {
      return;
    }
    persisted = true;
    consume(decoder.decode());
    const content = assistantText.trim().slice(0, MAX_PERSISTED_CHARS);
    if (!content) {
      return;
    }
    await onComplete(content, capturedCitations);
  }

  const reader = source.getReader();

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) {
        await finalize();
        controller.close();
        return;
      }
      if (value) {
        controller.enqueue(value);
        consume(decoder.decode(value, { stream: true }));
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined);
      await finalize();
    },
  });
}
