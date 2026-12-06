import { NextResponse } from "next/server";

import { withWorkspaceRoute } from "@/lib/server/route";
import { getDocumentChunksForActor } from "@/lib/server/workspace";

export const runtime = "nodejs";

export const GET = withWorkspaceRoute<{ documentId: string }>(
  {},
  async ({ actor, params }) => {
    const chunks = await getDocumentChunksForActor(actor, params.documentId);
    return NextResponse.json(
      { chunks },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  }
);
