import { NextResponse } from "next/server";

import { buildWorkspaceState } from "@/lib/server/actor";
import { withWorkspaceRoute } from "@/lib/server/route";
import {
  selectActiveDocumentForActor,
  syncDocumentStatus,
} from "@/lib/server/workspace";

export const runtime = "nodejs";

export const GET = withWorkspaceRoute(
  { withWorkspace: true },
  async ({ actor }) => {
    const state = buildWorkspaceState(actor);

    if (state.activeDocument) {
      const hydrated = await syncDocumentStatus(
        actor,
        state.activeDocument.documentId,
        undefined,
        actor.activeDocument ?? undefined
      ).catch(() => null);

      if (hydrated) {
        state.activeDocument = hydrated;
      }
    }

    return NextResponse.json(state);
  }
);

export const POST = withWorkspaceRoute(
  { withWorkspace: true },
  async ({ request, actor }) => {
    const body = (await request.json().catch(() => null)) as {
      documentId?: string;
    } | null;

    if (!body?.documentId) {
      return NextResponse.json(
        { detail: "A documentId is required." },
        { status: 400 }
      );
    }

    const knownDocument = actor.documents.find(
      (document) => document.documentId === body.documentId
    );
    const state = await selectActiveDocumentForActor(actor, body.documentId);
    if (state.activeDocument) {
      const hydrated = await syncDocumentStatus(
        actor,
        state.activeDocument.documentId,
        undefined,
        knownDocument
      ).catch(() => null);

      if (hydrated) {
        state.activeDocument = hydrated;
      }
    }

    return NextResponse.json(state);
  }
);
