import { NextResponse } from "next/server";

import { withWorkspaceRoute } from "@/lib/server/route";
import { regenerateDocumentInsightsForActor } from "@/lib/server/workspace";

export const runtime = "nodejs";

export const POST = withWorkspaceRoute<{ documentId: string }>(
  {
    rateLimitScope: "retry",
    rateLimitMessage: "Too many regenerate attempts. Try again shortly.",
  },
  async ({ actor, params }) => {
    return NextResponse.json(
      await regenerateDocumentInsightsForActor(actor, params.documentId)
    );
  }
);
