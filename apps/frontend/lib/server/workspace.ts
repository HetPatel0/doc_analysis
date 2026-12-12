import { and, desc, eq, sql } from "drizzle-orm";

import { db } from "@/lib/db";
import { documents, messages, usageSubjects } from "@/lib/db/schema";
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
import { teeAssistantStream } from "@/lib/server/sse";
import {
  GUEST_CHAT_LIMIT,
  GUEST_UPLOAD_LIMIT,
  normalizeSourceKind,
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
  createdAt: string;
};

export type DocumentFile = BackendFileResponse;

const MAX_MESSAGE_CHARS = 20000;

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

  return document;
}

export async function selectActiveDocumentForActor(
  actor: ActorContext,
  documentId: string
): Promise<WorkspaceState> {
  const document = await assertDocumentOwnership(actor, documentId);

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
): Promise<void> {
  await assertDocumentOwnership(actor, documentId);
  await client.deleteDocument(documentId);

  await db.transaction(async (tx) => {
    await tx.delete(messages).where(eq(messages.documentId, documentId));
    await tx.delete(documents).where(eq(documents.documentId, documentId));

    if (actor.usage?.activeDocumentId === documentId) {
      await tx
        .update(usageSubjects)
        .set({ activeDocumentId: null, updatedAt: new Date() })
        .where(
          and(
            eq(usageSubjects.ownerType, actor.type),
            eq(usageSubjects.ownerId, actor.ownerId)
          )
        );
    }
  });
}

export async function listMessagesForActor(
  actor: ActorContext,
  documentId: string
): Promise<StoredMessage[]> {
  await assertDocumentOwnership(actor, documentId);

  // Fetch newest-first so long conversations keep the recent turns, then
  // restore chronological order for rendering.
  const rows = await db
    .select()
    .from(messages)
    .where(eq(messages.documentId, documentId))
    .orderBy(desc(messages.createdAt))
    .limit(200);

  return rows.reverse().map((row) => ({
    id: row.id,
    role: row.role as "user" | "assistant",
    content: row.content,
    createdAt: row.createdAt.toISOString(),
  }));
}

export async function saveMessageForActor(
  actor: ActorContext,
  documentId: string,
  role: "user" | "assistant",
  content: string
): Promise<StoredMessage> {
  await assertDocumentOwnership(actor, documentId);

  const trimmed = content.trim();
  if (role !== "user" && role !== "assistant") {
    throw new BadRequestError("Role must be user or assistant.");
  }
  if (!trimmed) {
    throw new BadRequestError("Message content is required.");
  }

  const [row] = await db
    .insert(messages)
    .values({
      documentId,
      role,
      content: trimmed.slice(0, MAX_MESSAGE_CHARS),
    })
    .returning();

  return {
    id: row.id,
    role: row.role as "user" | "assistant",
    content: row.content,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function streamChatForActor(
  actor: ActorContext,
  documentId: string,
  message: string,
  history: ChatHistoryTurn[] = [],
  client: BackendClient = backendClient
): Promise<ReadableStream<Uint8Array>> {
  const trimmedMessage = message.trim();

  if (!trimmedMessage) {
    throw new BadRequestError("Message is required.");
  }

  await assertDocumentOwnership(actor, documentId);

  const currentChatCount = actor.usage?.chatCount ?? 0;
  if (actor.type === "guest" && currentChatCount >= GUEST_CHAT_LIMIT) {
    throw new ForbiddenError(
      "You have used all 3 guest chats. Log in to continue."
    );
  }

  const backendStream = await client.openChatStream(
    documentId,
    trimmedMessage,
    history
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

  return teeAssistantStream(backendStream, async (content) => {
    try {
      await db.insert(messages).values({
        documentId,
        role: "assistant",
        content,
      });
    } catch (error) {
      console.error("Could not persist the assistant message.", error);
    }
  });
}

export async function syncDocumentStatus(
  actor: ActorContext,
  documentId: string,
  client: BackendClient = backendClient
): Promise<DocumentSummary> {
  const existing = await assertDocumentOwnership(actor, documentId);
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

  return {
    ...withBackendSource(
      toDocumentSummary(updated)!,
      result.source_kind,
      result.mime_type
    ),
    summary: result.summary ?? null,
    keyPoints: result.key_points ?? [],
    actionItems: result.action_items ?? [],
    quiz: result.quiz ?? [],
    error: result.error ?? null,
    insightsStatus: result.insights_status,
    stalled: Boolean(result.stalled),
  };
}

export async function getDocumentChunksForActor(
  actor: ActorContext,
  documentId: string,
  client: BackendClient = backendClient
): Promise<DocumentChunk[]> {
  await assertDocumentOwnership(actor, documentId);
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
  await assertDocumentOwnership(actor, documentId);
  await client.retryDocument(documentId);
  return syncDocumentStatus(actor, documentId, client);
}

export async function getDocumentFileForActor(
  actor: ActorContext,
  documentId: string,
  range?: string | null,
  ifRange?: string | null,
  view?: string | null,
  client: BackendClient = backendClient
): Promise<DocumentFile> {
  await assertDocumentOwnership(actor, documentId);
  return client.fetchDocumentFile(documentId, range, ifRange, view);
}
