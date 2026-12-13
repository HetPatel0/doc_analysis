import { AsyncLocalStorage } from "node:async_hooks";

export const REQUEST_ID_HEADER = "X-Request-ID";
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

type RequestContext = {
  requestId: string;
};

const requestContextStorage = new AsyncLocalStorage<RequestContext>();

export function sanitizeRequestId(value: string | null | undefined): string {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (REQUEST_ID_PATTERN.test(trimmed)) {
      return trimmed;
    }
  }
  return crypto.randomUUID();
}

export function resolveRequestId(request: Request): string {
  return sanitizeRequestId(request.headers.get(REQUEST_ID_HEADER));
}

export function runWithRequestContext<T>(
  requestId: string,
  fn: () => Promise<T>
): Promise<T> {
  return requestContextStorage.run({ requestId }, fn);
}

export function getCurrentRequestId(): string | undefined {
  return requestContextStorage.getStore()?.requestId;
}

export function logServerEvent(
  level: "info" | "warn" | "error",
  payload: Record<string, unknown>
): void {
  const line = JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    ...payload,
  });
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}
