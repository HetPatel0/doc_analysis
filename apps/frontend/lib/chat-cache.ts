import type { Message } from "@/components/chat-message";

/**
 * Per-document chat history cache so switching back to a chat paints its
 * messages immediately while fresh history revalidates in the background.
 */
const MAX_CACHED_CHATS = 20;
const chatCache = new Map<string, Message[]>();

function trimCache() {
  while (chatCache.size > MAX_CACHED_CHATS) {
    const oldest = chatCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    chatCache.delete(oldest);
  }
}

export function getCachedMessages(documentId: string): Message[] | null {
  const messages = chatCache.get(documentId);
  if (!messages) {
    return null;
  }
  chatCache.delete(documentId);
  chatCache.set(documentId, messages);
  return messages;
}

export function setCachedMessages(
  documentId: string,
  messages: Message[]
): void {
  chatCache.delete(documentId);
  chatCache.set(documentId, messages);
  trimCache();
}

export function updateCachedMessages(
  documentId: string,
  update: (current: Message[]) => Message[]
): void {
  const current = chatCache.get(documentId);
  if (!current) {
    return;
  }
  setCachedMessages(documentId, update(current));
}

export function clearCachedMessages(documentId: string): void {
  chatCache.delete(documentId);
}
