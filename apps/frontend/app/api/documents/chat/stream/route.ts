import { NextResponse } from "next/server";

import { withWorkspaceRoute } from "@/lib/server/route";
import { streamChatForActor } from "@/lib/server/workspace";
import { isAnswerMode, type AnswerMode } from "@/lib/workspace-types";

export const runtime = "nodejs";
export const maxDuration = 60;

export const POST = withWorkspaceRoute(
  {
    rateLimitScope: "chat",
    rateLimitMessage: "Too many messages. Try again shortly.",
  },
  async ({ request, actor }) => {
    const body = (await request.json().catch(() => null)) as {
      documentId?: string;
      message?: string;
      history?: Array<{ role: "user" | "assistant"; content: string }>;
      mode?: string;
    } | null;

    if (!body?.documentId || !body?.message) {
      return NextResponse.json(
        { detail: "Document and message are required." },
        { status: 400 }
      );
    }

    const mode: AnswerMode = isAnswerMode(body.mode) ? body.mode : "balanced";

    const stream = await streamChatForActor(
      actor,
      body.documentId,
      body.message,
      body.history ?? [],
      mode
    );

    return new NextResponse(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  }
);
