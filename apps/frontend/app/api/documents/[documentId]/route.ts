import { NextResponse } from "next/server";

import { withWorkspaceRoute } from "@/lib/server/route";
import {
  deleteDocumentForActor,
  syncDocumentStatus,
} from "@/lib/server/workspace";

export const runtime = "nodejs";

type DocumentParams = { documentId: string };

export const GET = withWorkspaceRoute<DocumentParams>(
  {},
  async ({ actor, params }) => {
    return NextResponse.json(
      await syncDocumentStatus(actor, params.documentId)
    );
  }
);

export const DELETE = withWorkspaceRoute<DocumentParams>(
  {},
  async ({ actor, params }) => {
    const result = await deleteDocumentForActor(actor, params.documentId);
    return NextResponse.json({
      documentId: params.documentId,
      status: "deleted",
      ...(result.activeUpdated
        ? { activeDocumentId: result.nextActiveDocumentId }
        : {}),
    });
  }
);
