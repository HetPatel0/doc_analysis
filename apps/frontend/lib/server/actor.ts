import { createHash } from "node:crypto";

import { and, desc, eq, sql } from "drizzle-orm";
import { cookies } from "next/headers";

import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { documents, usageSubjects } from "@/lib/db/schema";
import { clearOwnershipCacheForOwner } from "@/lib/server/ownership-cache";
import {
  GUEST_CHAT_LIMIT,
  GUEST_UPLOAD_LIMIT,
  type DocumentSummary,
  type WorkspaceState,
} from "@/lib/workspace-types";

const GUEST_COOKIE_NAME = "bookify_guest";

type SessionData = Awaited<ReturnType<typeof auth.api.getSession>>;

export type UsageRow = typeof usageSubjects.$inferSelect;
export type DocumentRow = typeof documents.$inferSelect;

export type ActorContext = {
  type: "guest" | "user";
  ownerId: string;
  session: SessionData;
  usage: UsageRow | null;
  activeDocument: DocumentRow | null;
  documents: DocumentRow[];
  guestCookie: string | null;
  shouldSetGuestCookie: boolean;
};

export type ResolveActorOptions = {
  /**
   * Workspace snapshots need the active document and full library. Scoped
   * routes (chat, file, status, messages) only need identity and usage, so
   * skipping these two queries removes round-trips from the hot path.
   */
  withWorkspace?: boolean;
};

function hashFingerprint(headers: Headers): string {
  const forwardedFor = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  const realIp = headers.get("x-real-ip");
  const userAgent = headers.get("user-agent") ?? "unknown";
  const language = headers.get("accept-language") ?? "unknown";

  return createHash("sha256")
    .update([forwardedFor ?? realIp ?? "unknown", userAgent, language].join("|"))
    .digest("hex");
}

async function listDocuments(
  ownerType: "guest" | "user",
  ownerId: string
): Promise<DocumentRow[]> {
  return db
    .select()
    .from(documents)
    .where(and(eq(documents.ownerType, ownerType), eq(documents.ownerId, ownerId)))
    .orderBy(desc(documents.createdAt));
}

function pickActiveDocument(
  documentList: DocumentRow[],
  activeDocumentId?: string | null
): DocumentRow | null {
  if (activeDocumentId) {
    const selected = documentList.find(
      (document) => document.documentId === activeDocumentId
    );
    if (selected) {
      return selected;
    }
  }

  return documentList[0] ?? null;
}

async function findUsage(
  executor: Pick<typeof db, "select">,
  ownerType: "guest" | "user",
  ownerId: string
): Promise<UsageRow | null> {
  const [usage] = await executor
    .select()
    .from(usageSubjects)
    .where(
      and(eq(usageSubjects.ownerType, ownerType), eq(usageSubjects.ownerId, ownerId))
    )
    .limit(1);

  return usage ?? null;
}

async function ensureUsage(
  ownerType: "guest" | "user",
  ownerId: string,
  fingerprintHash?: string
): Promise<UsageRow> {
  const existing = await findUsage(db, ownerType, ownerId);

  if (existing) {
    if (
      ownerType === "guest" &&
      fingerprintHash &&
      existing.fingerprintHash !== fingerprintHash
    ) {
      const [updated] = await db
        .update(usageSubjects)
        .set({ fingerprintHash, updatedAt: new Date() })
        .where(eq(usageSubjects.id, existing.id))
        .returning();

      return updated;
    }

    return existing;
  }

  const [created] = await db
    .insert(usageSubjects)
    .values({
      ownerType,
      ownerId,
      fingerprintHash: ownerType === "guest" ? fingerprintHash ?? null : null,
    })
    .returning();

  return created;
}

async function claimGuestResources(guestId: string, userId: string) {
  await db.transaction(async (tx) => {
    const guestUsage = await findUsage(tx, "guest", guestId);

    if (guestUsage) {
      const userUsage = await findUsage(tx, "user", userId);

      if (userUsage) {
        await tx
          .update(usageSubjects)
          .set({
            uploadCount: sql`${usageSubjects.uploadCount} + ${guestUsage.uploadCount}`,
            chatCount: sql`${usageSubjects.chatCount} + ${guestUsage.chatCount}`,
            ...(guestUsage.activeDocumentId
              ? { activeDocumentId: guestUsage.activeDocumentId }
              : {}),
            updatedAt: new Date(),
          })
          .where(eq(usageSubjects.id, userUsage.id));
      } else {
        await tx.insert(usageSubjects).values({
          ownerType: "user",
          ownerId: userId,
          uploadCount: guestUsage.uploadCount,
          chatCount: guestUsage.chatCount,
          activeDocumentId: guestUsage.activeDocumentId,
        });
      }

      await tx
        .delete(usageSubjects)
        .where(eq(usageSubjects.id, guestUsage.id));
    }

    await tx
      .update(documents)
      .set({
        ownerType: "user",
        ownerId: userId,
        updatedAt: new Date(),
      })
      .where(and(eq(documents.ownerType, "guest"), eq(documents.ownerId, guestId)));
  });
  clearOwnershipCacheForOwner({ type: "guest", ownerId: guestId });
  clearOwnershipCacheForOwner({ type: "user", ownerId: userId });
}

export async function resolveActor(
  request: Request,
  options: ResolveActorOptions = {}
): Promise<ActorContext> {
  const withWorkspace = options.withWorkspace ?? true;
  const session = await auth.api.getSession({ headers: request.headers });
  const cookieStore = await cookies();
  const guestCookie = cookieStore.get(GUEST_COOKIE_NAME)?.value ?? null;
  const fingerprintHash = hashFingerprint(request.headers);

  if (session?.user?.id) {
    if (guestCookie) {
      await claimGuestResources(guestCookie, session.user.id);
    }

    const [usage, documentList] = await Promise.all([
      ensureUsage("user", session.user.id),
      withWorkspace ? listDocuments("user", session.user.id) : Promise.resolve([]),
    ]);
    const activeDocument = withWorkspace
      ? pickActiveDocument(documentList, usage.activeDocumentId)
      : null;

    return {
      type: "user",
      ownerId: session.user.id,
      session,
      usage,
      activeDocument,
      documents: documentList,
      guestCookie,
      shouldSetGuestCookie: false,
    };
  }

  let resolvedGuestId = guestCookie;

  if (!resolvedGuestId) {
    const [fingerprintMatch] = await db
      .select()
      .from(usageSubjects)
      .where(
        and(
          eq(usageSubjects.ownerType, "guest"),
          eq(usageSubjects.fingerprintHash, fingerprintHash)
        )
      )
      .limit(1);

    resolvedGuestId = fingerprintMatch?.ownerId ?? crypto.randomUUID();
  }

  const [usage, documentList] = await Promise.all([
    ensureUsage("guest", resolvedGuestId, fingerprintHash),
    withWorkspace
      ? listDocuments("guest", resolvedGuestId)
      : Promise.resolve([]),
  ]);
  const activeDocument = withWorkspace
    ? pickActiveDocument(documentList, usage.activeDocumentId)
    : null;

  return {
    type: "guest",
    ownerId: resolvedGuestId,
    session: null,
    usage,
    activeDocument,
    documents: documentList,
    guestCookie: resolvedGuestId,
    shouldSetGuestCookie: guestCookie !== resolvedGuestId,
  };
}

export function applyActorCookies<
  TResponse extends Response & {
    cookies?: {
      set: (name: string, value: string, options: Record<string, unknown>) => void;
    };
  },
>(actor: ActorContext, response: TResponse): TResponse {
  if (actor.type !== "guest" || !actor.shouldSetGuestCookie || !actor.guestCookie) {
    return response;
  }

  response.cookies?.set(GUEST_COOKIE_NAME, actor.guestCookie, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 60 * 60 * 24 * 365,
  });

  return response;
}

export function toDocumentSummary(document: DocumentRow | null): DocumentSummary | null {
  if (!document) {
    return null;
  }

  return {
    documentId: document.documentId,
    fileName: document.fileName,
    status: document.status,
    chunksIndexed: document.chunksIndexed,
    chatsUsed: document.chatsUsed,
    createdAt: document.createdAt.toISOString(),
  };
}

export function buildWorkspaceState(actor: ActorContext): WorkspaceState {
  const chatCount = actor.usage?.chatCount ?? 0;
  const uploadCount = actor.usage?.uploadCount ?? 0;

  return {
    viewer: {
      isAuthenticated: actor.type === "user",
      name: actor.session?.user?.name ?? null,
      email: actor.session?.user?.email ?? null,
    },
    limits: {
      maxChats: actor.type === "guest" ? GUEST_CHAT_LIMIT : null,
      remainingChats:
        actor.type === "guest" ? Math.max(0, GUEST_CHAT_LIMIT - chatCount) : null,
      chatsUsed: chatCount,
      uploadCount,
      uploadAllowed:
        actor.type === "guest" ? uploadCount < GUEST_UPLOAD_LIMIT : true,
      limitReached: actor.type === "guest" ? chatCount >= GUEST_CHAT_LIMIT : false,
    },
    activeDocument: toDocumentSummary(actor.activeDocument),
    documents: actor.documents
      .map((document) => toDocumentSummary(document))
      .filter((document): document is DocumentSummary => document !== null),
  };
}
