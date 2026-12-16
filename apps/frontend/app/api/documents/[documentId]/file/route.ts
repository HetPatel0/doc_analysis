import { NextResponse } from "next/server";

import { withWorkspaceRoute } from "@/lib/server/route";
import { getDocumentFileForActor } from "@/lib/server/workspace";

export const runtime = "nodejs";

const FORWARDED_HEADERS = [
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "content-disposition",
  "etag",
  "last-modified",
  "cache-control",
] as const;

export const GET = withWorkspaceRoute<{ documentId: string }>(
  {},
  async ({ request, actor, params }) => {
    const file = await getDocumentFileForActor(
      actor,
      params.documentId,
      request.headers.get("range"),
      request.headers.get("if-range"),
      new URL(request.url).searchParams.get("view")
    );

    const headers = new Headers();
    for (const name of FORWARDED_HEADERS) {
      const value = file.headers.get(name);
      if (value) {
        headers.set(name, value);
      }
    }

    // Preserve the upstream 206/416 status and range headers so PDF.js can
    // stream the first pages instead of downloading the whole file.
    if (!headers.has("content-type")) {
      headers.set("content-type", "application/octet-stream");
    }
    if (!headers.has("content-disposition")) {
      headers.set("content-disposition", "inline");
    }
    if (!headers.has("accept-ranges")) {
      headers.set("accept-ranges", "bytes");
    }
    if (!headers.has("cache-control")) {
      headers.set("cache-control", "private, max-age=86400, immutable");
    }

    return new NextResponse(file.body, { status: file.status, headers });
  }
);
