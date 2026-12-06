import { NextResponse } from "next/server";

import { withWorkspaceRoute } from "@/lib/server/route";
import { retryDocumentForActor } from "@/lib/server/workspace";

export const runtime = "nodejs";

export const POST = withWorkspaceRoute<{ documentId: string }>(
  {
    rateLimitScope: "retry",
    rateLimitMessage: "Too many retry attempts. Try again shortly.",
  },
  async ({ actor, params }) => {
    return NextResponse.json(
      await retryDocumentForActor(actor, params.documentId)
    );
  }
);
