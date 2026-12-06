import { NextResponse } from "next/server";

import {
  applyActorCookies,
  resolveActor,
  type ActorContext,
} from "@/lib/server/actor";
import { AppError } from "@/lib/server/errors";
import { rateLimit, type RateLimitScope } from "@/lib/server/rate-limit";

type RouteContext<TParams> = {
  params: Promise<TParams>;
};

type WorkspaceRouteOptions = {
  rateLimitScope?: RateLimitScope;
  rateLimitMessage?: string;
  withWorkspace?: boolean;
};

type WorkspaceRouteHandler<TParams> = (context: {
  request: Request;
  actor: ActorContext;
  params: TParams;
}) => Promise<NextResponse>;

/**
 * Wrap a Next.js App Router handler with actor resolution, optional rate
 * limiting, typed domain error mapping, and guaranteed guest cookie output.
 */
export function withWorkspaceRoute<TParams = Record<string, never>>(
  options: WorkspaceRouteOptions,
  handler: WorkspaceRouteHandler<TParams>
) {
  return async (
    request: Request,
    routeContext: RouteContext<TParams>
  ): Promise<NextResponse> => {
    let actor: ActorContext | null = null;

    try {
      actor = await resolveActor(request, {
        withWorkspace: options.withWorkspace ?? false,
      });

      if (options.rateLimitScope) {
        const retryAfter = rateLimit(actor, options.rateLimitScope);
        if (retryAfter) {
          return applyActorCookies(
            actor,
            NextResponse.json(
              {
                detail:
                  options.rateLimitMessage ??
                  "Too many requests. Please slow down and try again.",
              },
              {
                status: 429,
                headers: { "Retry-After": String(retryAfter) },
              }
            )
          );
        }
      }

      const params = routeContext?.params
        ? await routeContext.params
        : ({} as TParams);
      const response = await handler({ request, actor, params });
      return applyActorCookies(actor, response);
    } catch (error) {
      const status = error instanceof AppError ? error.status : 500;
      const detail =
        error instanceof Error ? error.message : "An unexpected error occurred.";
      const response = NextResponse.json({ detail }, { status });
      return actor ? applyActorCookies(actor, response) : response;
    }
  };
}
