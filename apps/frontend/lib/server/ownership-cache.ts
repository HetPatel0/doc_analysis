type Owner = {
  type: "guest" | "user";
  ownerId: string;
};

/**
 * Short-lived proof that an actor owns a document. Hot routes (PDF Range
 * requests, chat history on switch) run on every interaction, and each
 * uncached check costs a Neon round-trip. Ownership only changes on guest
 * claim/delete, both of which clear the relevant entries immediately.
 */
const OWNERSHIP_TTL_MS = 30_000;
const MAX_ENTRIES = 2000;
const entries = new Map<string, number>();

function keyFor(owner: Owner, documentId: string): string {
  return `${owner.type}:${owner.ownerId}:${documentId}`;
}

export function isOwnershipCached(owner: Owner, documentId: string): boolean {
  const key = keyFor(owner, documentId);
  const expiresAt = entries.get(key);
  if (expiresAt === undefined) {
    return false;
  }
  if (expiresAt <= Date.now()) {
    entries.delete(key);
    return false;
  }
  return true;
}

export function markOwnershipCached(owner: Owner, documentId: string): void {
  const key = keyFor(owner, documentId);
  entries.delete(key);
  entries.set(key, Date.now() + OWNERSHIP_TTL_MS);

  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    entries.delete(oldest);
  }
}

export function forgetOwnershipForDocument(documentId: string): void {
  const suffix = `:${documentId}`;
  for (const key of entries.keys()) {
    if (key.endsWith(suffix)) {
      entries.delete(key);
    }
  }
}

export function clearOwnershipCacheForOwner(owner: Owner): void {
  const prefix = `${owner.type}:${owner.ownerId}:`;
  for (const key of entries.keys()) {
    if (key.startsWith(prefix)) {
      entries.delete(key);
    }
  }
}

export function clearOwnershipCache(): void {
  entries.clear();
}
