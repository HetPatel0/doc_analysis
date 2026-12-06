const MAX_PERSISTED_CHARS = 20000;

/**
 * Tee an SSE byte stream from the backend, collecting `event: token` text
 * and persisting the assembled assistant reply when the stream finishes or
 * is cancelled by the client.
 */
export function teeAssistantStream(
  source: ReadableStream<Uint8Array>,
  onComplete: (content: string) => Promise<void>
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  let pending = "";
  let assistantText = "";
  let persisted = false;

  function consume(text: string) {
    pending += text;
    let boundary = pending.indexOf("\n\n");

    while (boundary !== -1) {
      const block = pending.slice(0, boundary);
      pending = pending.slice(boundary + 2);

      const event = /^event:\s*(.+)$/m.exec(block)?.[1]?.trim();
      if (event === "token") {
        const data = /^data:\s*(.+)$/m.exec(block)?.[1];
        if (data) {
          try {
            const parsed = JSON.parse(data) as { token?: string };
            if (typeof parsed.token === "string") {
              assistantText += parsed.token;
            }
          } catch {
            // Ignore malformed frames; the raw stream still reaches the client.
          }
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
    await onComplete(content);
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
