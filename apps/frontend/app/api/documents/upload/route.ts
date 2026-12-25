import { NextResponse } from "next/server";

import { withWorkspaceRoute } from "@/lib/server/route";
import { uploadDocumentForActor } from "@/lib/server/workspace";
import { validateUploadFile } from "@/lib/upload";

export const runtime = "nodejs";
export const maxDuration = 60;

export const POST = withWorkspaceRoute(
  {
    rateLimitScope: "upload",
    rateLimitMessage: "Too many uploads. Try again shortly.",
  },
  async ({ request, actor }) => {
    const formData = await request.formData();
    const file = formData.get("file");

    if (!(file instanceof File)) {
      return NextResponse.json(
        { detail: "A document file is required." },
        { status: 400 }
      );
    }

    const validationError = validateUploadFile(file);
    if (validationError) {
      return NextResponse.json({ detail: validationError }, { status: 400 });
    }

    return NextResponse.json(await uploadDocumentForActor(actor, file));
  }
);
