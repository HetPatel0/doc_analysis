import { NextResponse } from "next/server";

import { withWorkspaceRoute } from "@/lib/server/route";
import { importDocumentForActor } from "@/lib/server/workspace";
import { isValidImportUrl } from "@/lib/upload";

export const runtime = "nodejs";
export const maxDuration = 60;

export const POST = withWorkspaceRoute(
  {
    rateLimitScope: "upload",
    rateLimitMessage: "Too many imports. Try again shortly.",
  },
  async ({ request, actor }) => {
    const body = (await request.json().catch(() => null)) as {
      url?: string;
    } | null;

    if (!body?.url) {
      return NextResponse.json(
        { detail: "Paste a URL to import." },
        { status: 400 }
      );
    }

    const validationError = isValidImportUrl(body.url);
    if (validationError) {
      return NextResponse.json({ detail: validationError }, { status: 400 });
    }

    return NextResponse.json(await importDocumentForActor(actor, body.url));
  }
);
