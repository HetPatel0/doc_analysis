import { NextResponse } from "next/server";

import { withWorkspaceRoute } from "@/lib/server/route";
import {
  listMessagesForActor,
  saveMessageForActor,
} from "@/lib/server/workspace";

export const runtime = "nodejs";

type DocumentParams = { documentId: string };

export const GET = withWorkspaceRoute<DocumentParams>(
  {},
  async ({ actor, params }) => {
    return NextResponse.json({
      messages: await listMessagesForActor(actor, params.documentId),
    });
  }
);

export const POST = withWorkspaceRoute<DocumentParams>(
  {},
  async ({ request, actor, params }) => {
    const body = (await request.json().catch(() => null)) as {
      role?: string;
      content?: string;
      citations?: unknown;
    } | null;

    if (
      (body?.role !== "user" && body?.role !== "assistant") ||
      !body.content?.trim()
    ) {
      return NextResponse.json(
        { detail: "Role and content are required." },
        { status: 400 }
      );
    }

    return NextResponse.json({
      message: await saveMessageForActor(
        actor,
        params.documentId,
        body.role,
        body.content,
        body.citations
      ),
    });
  }
);
