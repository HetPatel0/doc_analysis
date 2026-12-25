import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";

import {
  applyActorCookies,
  resolveActor,
  type ActorContext,
} from "@/lib/server/actor";
import { AppError } from "@/lib/server/errors";
import { rateLimit, type RateLimitScope } from "@/lib/server/rate-limit";
import {
  logServerEvent,
  REQUEST_ID_HEADER,
  resolveRequestId,
  runWithRequestContext,
} from "@/lib/server/request-context";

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

function attachRequestId(response: NextResponse, requestId: string): NextResponse {
  response.headers.set(REQUEST_ID_HEADER, requestId);
  return response;
}

/**
 * Wrap a Next.js App Router handler with request ID propagation, actor
 * resolution, optional rate limiting, typed domain error mapping, structured
 * 5xx error reporting, and guaranteed guest cookie output.
 */
export function withWorkspaceRoute<TParams = Record<string, never>>(
  options: WorkspaceRouteOptions,
  handler: WorkspaceRouteHandler<TParams>
) {
  return async (
    request: Request,
    routeContext: RouteContext<TParams>
  ): Promise<NextResponse> => {
    const requestId = resolveRequestId(request);
    const routePath = new URL(request.url).pathname;

    return runWithRequestContext(requestId, async () => {
      let actor: ActorContext | null = null;

      try {
        actor = await resolveActor(request, {
          withWorkspace: options.withWorkspace ?? false,
        });

        if (options.rateLimitScope) {
          const retryAfter = rateLimit(actor, options.rateLimitScope);
          if (retryAfter) {
            const limited = applyActorCookies(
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
            return attachRequestId(limited, requestId);
          }
        }

        const params = routeContext?.params
          ? await routeContext.params
          : ({} as TParams);
        const response = await handler({ request, actor, params });
        return attachRequestId(applyActorCookies(actor, response), requestId);
      } catch (error) {
        const isAppError = error instanceof AppError;
        const status = isAppError ? error.status : 500;
        const internalDetail =
          error instanceof Error
            ? error.message
            : "An unexpected error occurred.";
        const clientDetail = isAppError
          ? error.message
          : "An unexpected error occurred.";

        if (status >= 500) {
          logServerEvent("error", {
            event: "api_error",
            request_id: requestId,
            method: request.method,
            path: routePath,
            status_code: status,
            actor_type: actor?.type ?? "unknown",
            error: internalDetail,
          });
          Sentry.withScope((scope) => {
            scope.setTag("request_id", requestId);
            scope.setTag("route", routePath);
            scope.setTag("method", request.method);
            scope.setTag("status_code", String(status));
            if (actor) {
              scope.setTag("actor_type", actor.type);
            }
            Sentry.captureException(error);
          });
        }

        const response = NextResponse.json({ detail: clientDetail }, { status });
        return attachRequestId(
          actor ? applyActorCookies(actor, response) : response,
          requestId
        );
      }
    });
  };
}
