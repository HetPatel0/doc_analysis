import { and, desc, eq, sql } from "drizzle-orm";

import { sanitizeCitations } from "@/lib/citations";
import { db } from "@/lib/db";
import {
  documents,
  messages,
  usageSubjects,
  type CitationRecord,
} from "@/lib/db/schema";
import {
  buildWorkspaceState,
  toDocumentSummary,
  type ActorContext,
  type DocumentRow,
} from "@/lib/server/actor";
import {
  backendClient,
  type BackendClient,
  type BackendFileResponse,
  type ChatHistoryTurn,
} from "@/lib/server/backend-client";
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from "@/lib/server/errors";
import {
  forgetOwnershipForDocument,
  isOwnershipCached,
  markOwnershipCached,
} from "@/lib/server/ownership-cache";
import { teeAssistantStream } from "@/lib/server/sse";
import {
  GUEST_CHAT_LIMIT,
  GUEST_UPLOAD_LIMIT,
  normalizeSourceKind,
  type AnswerMode,
  type DocumentSummary,
  type UploadDocumentResponse,
  type WorkspaceState,
} from "@/lib/workspace-types";

export type { ActorContext } from "@/lib/server/actor";
export {
  applyActorCookies,
  buildWorkspaceState,
  resolveActor,
} from "@/lib/server/actor";

export type DocumentChunk = {
  /** 1-based chunk number, matching citation labels. */
  chunk: number;
  page: number | null;
  startIndex: number | null;
  label: string;
};

export type StoredMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  citations: CitationRecord[];
  createdAt: string;
};

export type DocumentFile = BackendFileResponse;

const MAX_MESSAGE_CHARS = 20000;

type HydratedCacheEntry = {
  summary: DocumentSummary;
  expiresAt: number;
};

const HYDRATED_CACHE_MAX_ENTRIES = 200;
const hydratedStatusCache = new Map<string, HydratedCacheEntry>();

function hydratedCacheTtl(summary: DocumentSummary): number {
  const terminal =
    summary.status === "failed" ||
    (summary.status === "ready" &&
      (summary.insightsStatus === "ready" ||
        summary.insightsStatus === "unavailable"));
  return terminal ? 5 * 60_000 : 2_000;
}

function getCachedHydratedStatus(
  documentId: string
): DocumentSummary | null {
  const entry = hydratedStatusCache.get(documentId);
  if (!entry) {
    return null;
  }
  if (entry.expiresAt <= Date.now()) {
    hydratedStatusCache.delete(documentId);
    return null;
  }
  return entry.summary;
}

function setCachedHydratedStatus(summary: DocumentSummary): void {
  hydratedStatusCache.delete(summary.documentId);
  hydratedStatusCache.set(summary.documentId, {
    summary,
    expiresAt: Date.now() + hydratedCacheTtl(summary),
  });

  while (hydratedStatusCache.size > HYDRATED_CACHE_MAX_ENTRIES) {
    const oldest = hydratedStatusCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    hydratedStatusCache.delete(oldest);
  }
}

function forgetDocumentCaches(documentId: string): void {
  hydratedStatusCache.delete(documentId);
  forgetOwnershipForDocument(documentId);
}

/** Prefer the backend's stored kind/MIME over the file-name guess. */
function withBackendSource(
  summary: DocumentSummary,
  sourceKind?: string | null,
  mimeType?: string | null
): DocumentSummary {
  return {
    ...summary,
    sourceKind: normalizeSourceKind(sourceKind) ?? summary.sourceKind,
    mimeType: mimeType ?? summary.mimeType,
  };
}

export async function assertDocumentOwnership(
  actor: ActorContext,
  documentId: string
): Promise<DocumentRow> {
  const [document] = await db
    .select()
    .from(documents)
    .where(
      and(
        eq(documents.documentId, documentId),
        eq(documents.ownerType, actor.type),
        eq(documents.ownerId, actor.ownerId)
      )
    )
    .limit(1);

  if (!document) {
    throw new NotFoundError("Document not found for this workspace.");
  }

  markOwnershipCached(actor, documentId);
  return document;
}

export async function selectActiveDocumentForActor(
  actor: ActorContext,
  documentId: string
): Promise<WorkspaceState> {
  // The workspace snapshot already loaded every document owned by this actor,
  // so switching only needs to persist the pointer. Avoid re-querying the row.
  const document = actor.documents.find(
    (item) => item.documentId === documentId
  );
  if (!document) {
    throw new NotFoundError("Document not found for this workspace.");
  }
  markOwnershipCached(actor, documentId);

  const [usage] = await db
    .update(usageSubjects)
    .set({ activeDocumentId: documentId, updatedAt: new Date() })
    .where(
      and(
        eq(usageSubjects.ownerType, actor.type),
        eq(usageSubjects.ownerId, actor.ownerId)
      )
    )
    .returning();

  return buildWorkspaceState({
    ...actor,
    usage: usage ?? actor.usage,
    activeDocument: document,
  });
}

async function registerDocumentForActor(
  actor: ActorContext,
  backendDocument: {
    document_id: string;
    file_name: string;
    source_kind?: string | null;
    mime_type?: string | null;
  }
): Promise<DocumentSummary> {
  const document = await db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(documents)
      .values({
        documentId: backendDocument.document_id,
        ownerType: actor.type,
        ownerId: actor.ownerId,
        fileName: backendDocument.file_name,
        status: "queued",
      })
      .returning();

    await tx
      .update(usageSubjects)
      .set({
        uploadCount: sql`${usageSubjects.uploadCount} + 1`,
        activeDocumentId: inserted.documentId,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(usageSubjects.ownerType, actor.type),
          eq(usageSubjects.ownerId, actor.ownerId)
        )
      );

    return inserted;
  });

  return withBackendSource(
    toDocumentSummary(document)!,
    backendDocument.source_kind,
    backendDocument.mime_type
  );
}

function assertGuestUploadAvailable(actor: ActorContext) {
  if (
    actor.type === "guest" &&
    (actor.usage?.uploadCount ?? 0) >= GUEST_UPLOAD_LIMIT
  ) {
    throw new ForbiddenError(
      "Guest mode supports one document. Log in to upload more."
    );
  }
}

export async function uploadDocumentForActor(
  actor: ActorContext,
  file: File,
  client: BackendClient = backendClient
): Promise<UploadDocumentResponse> {
  assertGuestUploadAvailable(actor);
  const result = await client.uploadFile(file);
  return {
    document: await registerDocumentForActor(actor, result),
  };
}

export async function importDocumentForActor(
  actor: ActorContext,
  url: string,
  client: BackendClient = backendClient
): Promise<UploadDocumentResponse> {
  assertGuestUploadAvailable(actor);

  const trimmed = url.trim();
  if (!trimmed) {
    throw new BadRequestError("Enter a URL to import.");
  }

  const result = await client.importUrl(trimmed);
  return {
    document: await registerDocumentForActor(actor, {
      ...result,
      source_kind: result.source_kind ?? "url",
      mime_type: result.mime_type ?? "text/plain; charset=utf-8",
    }),
  };
}

export async function deleteDocumentForActor(
  actor: ActorContext,
  documentId: string,
  client: BackendClient = backendClient
): Promise<{ activeUpdated: boolean; nextActiveDocumentId: string | null }> {
  if (!isOwnershipCached(actor, documentId)) {
    await assertDocumentOwnership(actor, documentId);
  }

  try {
    await client.deleteDocument(documentId);
  } catch (error) {
    // If the backend already lost this document (partial failure or restore),
    // still purge the workspace row and chat messages so nothing is orphaned.
    if (!(error instanceof NotFoundError)) {
      throw error;
    }
  }

  // Single atomic round-trip: purge the owner-scoped document row, its chat
  // messages, and advance active_document_id to the next most recent doc if
  // this document was active (avoids multi-statement BEGIN/COMMIT latency).
  const result = await db.execute<{
    active_updated: boolean;
    next_document_id: string | null;
  }>(sql`
    with deleted_doc as (
      delete from document
      where document_id = ${documentId}
        and owner_type = ${actor.type}::owner_type
        and owner_id = ${actor.ownerId}
      returning document_id
    ),
    deleted_messages as (
      delete from message
      where document_id in (select document_id from deleted_doc)
    ),
    next_doc as (
      select document_id
      from document
      where owner_type = ${actor.type}::owner_type
        and owner_id = ${actor.ownerId}
        and document_id <> ${documentId}
      order by created_at desc
      limit 1
    ),
    updated_usage as (
      update usage_subject
      set active_document_id = (select document_id from next_doc),
          updated_at = now()
      where owner_type = ${actor.type}::owner_type
        and owner_id = ${actor.ownerId}
        and active_document_id = ${documentId}
      returning active_document_id
    )
    select
      exists(select 1 from updated_usage) as active_updated,
      (select document_id from next_doc) as next_document_id
  `);
  forgetDocumentCaches(documentId);

  const row = result.rows?.[0];
  return {
    activeUpdated: Boolean(row?.active_updated),
    nextActiveDocumentId: row?.next_document_id ?? null,
  };
}

export async function listMessagesForActor(
  actor: ActorContext,
  documentId: string
): Promise<StoredMessage[]> {
  // Ownership is usually confirmed already by the workspace switch. When it
  // is not, run the ownership check and the message query in parallel so a
  // first-time switch pays one round-trip instead of two.
  const messagesPromise = db
    .select()
    .from(messages)
    .where(eq(messages.documentId, documentId))
    .orderBy(desc(messages.createdAt))
    .limit(200);

  let rows: Awaited<typeof messagesPromise>;
  if (isOwnershipCached(actor, documentId)) {
    rows = await messagesPromise;
  } else {
    const [, resolvedRows] = await Promise.all([
      assertDocumentOwnership(actor, documentId),
      messagesPromise,
    ]);
    rows = resolvedRows;
  }

  return rows.reverse().map((row) => ({
    id: row.id,
    role: row.role as "user" | "assistant",
    content: row.content,
    citations: Array.isArray(row.citations) ? row.citations : [],
    createdAt: row.createdAt.toISOString(),
  }));
}

export async function saveMessageForActor(
  actor: ActorContext,
  documentId: string,
  role: "user" | "assistant",
  content: string,
  citations?: unknown
): Promise<StoredMessage> {
  await assertDocumentOwnership(actor, documentId);

  const trimmed = content.trim();
  if (role !== "user" && role !== "assistant") {
    throw new BadRequestError("Role must be user or assistant.");
  }
  if (!trimmed) {
    throw new BadRequestError("Message content is required.");
  }

  const sanitizedCitations =
    role === "assistant" ? sanitizeCitations(citations) : [];

  const [row] = await db
    .insert(messages)
    .values({
      documentId,
      role,
      content: trimmed.slice(0, MAX_MESSAGE_CHARS),
      citations: sanitizedCitations.length > 0 ? sanitizedCitations : null,
    })
    .returning();

  return {
    id: row.id,
    role: row.role as "user" | "assistant",
    content: row.content,
    citations: Array.isArray(row.citations) ? row.citations : [],
    createdAt: row.createdAt.toISOString(),
  };
}

export async function streamChatForActor(
  actor: ActorContext,
  documentId: string,
  message: string,
  history: ChatHistoryTurn[] = [],
  mode: AnswerMode = "balanced",
  client: BackendClient = backendClient
): Promise<ReadableStream<Uint8Array>> {
  const trimmedMessage = message.trim();

  if (!trimmedMessage) {
    throw new BadRequestError("Message is required.");
  }

  if (!isOwnershipCached(actor, documentId)) {
    await assertDocumentOwnership(actor, documentId);
  }

  const currentChatCount = actor.usage?.chatCount ?? 0;
  if (actor.type === "guest" && currentChatCount >= GUEST_CHAT_LIMIT) {
    throw new ForbiddenError(
      "You have used all 3 guest chats. Log in to continue."
    );
  }

  const backendStream = await client.openChatStream(
    documentId,
    trimmedMessage,
    history,
    mode
  );

  await Promise.all([
    db.insert(messages).values({
      documentId,
      role: "user",
      content: trimmedMessage.slice(0, MAX_MESSAGE_CHARS),
    }),
    db
      .update(usageSubjects)
      .set({
        chatCount: sql`${usageSubjects.chatCount} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(usageSubjects.ownerType, actor.type),
          eq(usageSubjects.ownerId, actor.ownerId)
        )
      ),
    db
      .update(documents)
      .set({
        chatsUsed: sql`${documents.chatsUsed} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(documents.documentId, documentId)),
  ]);

  return teeAssistantStream(backendStream, async (content, citations) => {
    try {
      await db.insert(messages).values({
        documentId,
        role: "assistant",
        content,
        citations: citations.length > 0 ? citations : null,
      });
    } catch (error) {
      console.error("Could not persist the assistant message.", error);
    }
  });
}

export async function syncDocumentStatus(
  actor: ActorContext,
  documentId: string,
  client: BackendClient = backendClient,
  existingDocument?: DocumentRow
): Promise<DocumentSummary> {
  const cachedSummary = getCachedHydratedStatus(documentId);
  if (cachedSummary && isOwnershipCached(actor, documentId)) {
    return cachedSummary;
  }

  const existing =
    existingDocument ?? (await assertDocumentOwnership(actor, documentId));
  markOwnershipCached(actor, documentId);
  if (cachedSummary) {
    return cachedSummary;
  }

  const result = await client.getDocumentStatus(documentId);

  const chunksIndexed = result.chunks_indexed ?? null;
  const changed =
    existing.status !== result.status ||
    existing.fileName !== result.file_name ||
    existing.chunksIndexed !== chunksIndexed;

  const updated = changed
    ? (
        await db
          .update(documents)
          .set({
            status: result.status,
            fileName: result.file_name,
            chunksIndexed,
            updatedAt: new Date(),
          })
          .where(eq(documents.documentId, documentId))
          .returning()
      )[0]
    : existing;

  const summary: DocumentSummary = {
    ...withBackendSource(
      toDocumentSummary(updated)!,
      result.source_kind,
      result.mime_type
    ),
    summary: result.summary ?? null,
    keyPoints: result.key_points ?? [],
    actionItems: result.action_items ?? [],
    quiz: result.quiz ?? [],
    suggestedQuestions: Array.isArray(result.suggested_questions)
      ? result.suggested_questions.filter(
          (item): item is string =>
            typeof item === "string" && item.trim().length > 0
        )
      : [],
    insightsCoverage:
      typeof result.insights_coverage === "number"
        ? result.insights_coverage
        : null,
    error: result.error ?? null,
    insightsStatus: result.insights_status,
    stalled: Boolean(result.stalled),
  };
  setCachedHydratedStatus(summary);
  return summary;
}

export async function getDocumentChunksForActor(
  actor: ActorContext,
  documentId: string,
  client: BackendClient = backendClient
): Promise<DocumentChunk[]> {
  if (!isOwnershipCached(actor, documentId)) {
    await assertDocumentOwnership(actor, documentId);
  }
  const chunks = await client.getDocumentChunks(documentId);

  return chunks.map((chunk) => ({
    // The backend stores 0-based indexes; citations are 1-based.
    chunk: chunk.chunk_index + 1,
    page: chunk.page_number,
    startIndex: chunk.start_index,
    label: chunk.source_label,
  }));
}

export async function retryDocumentForActor(
  actor: ActorContext,
  documentId: string,
  client: BackendClient = backendClient
): Promise<DocumentSummary> {
  const existing = await assertDocumentOwnership(actor, documentId);
  hydratedStatusCache.delete(documentId);
  await client.retryDocument(documentId);
  return syncDocumentStatus(actor, documentId, client, existing);
}

export async function regenerateDocumentInsightsForActor(
  actor: ActorContext,
  documentId: string,
  client: BackendClient = backendClient
): Promise<DocumentSummary> {
  const existing = await assertDocumentOwnership(actor, documentId);
  hydratedStatusCache.delete(documentId);
  const result = await client.regenerateDocumentInsights(documentId);
  const summary: DocumentSummary = {
    ...withBackendSource(
      toDocumentSummary(existing)!,
      result.source_kind,
      result.mime_type
    ),
    status: result.status,
    fileName: result.file_name,
    chunksIndexed: result.chunks_indexed ?? existing.chunksIndexed,
    summary: result.summary ?? null,
    keyPoints: result.key_points ?? [],
    actionItems: result.action_items ?? [],
    quiz: result.quiz ?? [],
    suggestedQuestions: Array.isArray(result.suggested_questions)
      ? result.suggested_questions.filter(
          (item): item is string =>
            typeof item === "string" && item.trim().length > 0
        )
      : [],
    insightsCoverage:
      typeof result.insights_coverage === "number"
        ? result.insights_coverage
        : null,
    error: result.error ?? null,
    insightsStatus: result.insights_status ?? "pending",
    stalled: Boolean(result.stalled),
  };
  setCachedHydratedStatus(summary);
  return summary;
}

export async function getDocumentFileForActor(
  actor: ActorContext,
  documentId: string,
  range?: string | null,
  ifRange?: string | null,
  view?: string | null,
  client: BackendClient = backendClient
): Promise<DocumentFile> {
  if (!isOwnershipCached(actor, documentId)) {
    await assertDocumentOwnership(actor, documentId);
  }
  return client.fetchDocumentFile(documentId, range, ifRange, view);
}
