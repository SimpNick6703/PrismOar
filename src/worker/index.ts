import { Hono, type Context } from "hono";
import {
  errorEnvelope,
  okEnvelope,
  resolveRequestId,
  type ApiEnvelope,
} from "../shared/api-envelope.js";
import type { AppEnv } from "./env.js";

interface AppVariables {
  requestId: string;
}

type AppContext = Context<{ Bindings: AppEnv; Variables: AppVariables }>;

interface HealthPayload {
  readonly status: "ok";
}

/**
 * Builds the default strict Content Security Policy without unsafe script directives
 * or wildcard HTTPS connect-src origins.
 *
 * Example:
 * ```ts
 * const csp = buildCspHeader(["https://example.artifacts.cloudflare.net"]);
 * ```
 */
export function buildCspHeader(extraConnectOrigins: readonly string[] = []): string {
  const connectSources = ["'self'", ...extraConnectOrigins].join(" ");
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src ${connectSources}`,
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join("; ");
}

function applySecurityHeaders(headers: Headers, requestId: string): void {
  headers.set("X-Request-Id", requestId);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  headers.set("Cache-Control", "no-store");
  headers.set("Content-Security-Policy", buildCspHeader());
}

function jsonResponse<TData>(
  requestId: string,
  payload: ApiEnvelope<TData>,
  extraHeaders?: Readonly<Record<string, string>>,
): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
  });
  applySecurityHeaders(headers, requestId);
  if (extraHeaders !== undefined) {
    for (const [name, value] of Object.entries(extraHeaders)) {
      headers.set(name, value);
    }
  }
  return new Response(JSON.stringify(payload), {
    status: payload.statusCode,
    headers,
  });
}

function createApp(): Hono<{ Bindings: AppEnv; Variables: AppVariables }> {
  const app = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

  app.use("*", async (c: AppContext, next: () => Promise<void>) => {
    const requestId = resolveRequestId(c.req.header("X-Request-Id") ?? null);
    c.set("requestId", requestId);
    await next();
    applySecurityHeaders(c.res.headers, requestId);
  });

  app.all("/api/health", (c: AppContext) => {
    const requestId = c.get("requestId");
    const method = c.req.method.toUpperCase();

    if (method === "GET") {
      return jsonResponse<HealthPayload>(
        requestId,
        okEnvelope<HealthPayload>({
          requestId,
          data: { status: "ok" },
          message: "Service healthy.",
        }),
      );
    }

    if (method === "HEAD") {
      const headers = new Headers({
        "Content-Type": "application/json; charset=utf-8",
      });
      applySecurityHeaders(headers, requestId);
      return new Response(null, { status: 200, headers });
    }

    return jsonResponse<null>(
      requestId,
      errorEnvelope({
        requestId,
        statusCode: 405,
        responseCode: "METHOD_NOT_ALLOWED",
        message: "Method not allowed.",
        retryable: false,
        details: { method },
      }),
      { Allow: "GET, HEAD" },
    );
  });

  app.notFound((c: AppContext) => {
    const requestId = c.get("requestId") ?? resolveRequestId(null);
    return jsonResponse<null>(
      requestId,
      errorEnvelope({
        requestId,
        statusCode: 404,
        responseCode: "NOT_FOUND",
        message: "Route not found.",
        retryable: false,
      }),
    );
  });

  app.onError((_err: Error, c: AppContext) => {
    const requestId = c.get("requestId") ?? resolveRequestId(null);
    return jsonResponse<null>(
      requestId,
      errorEnvelope({
        requestId,
        statusCode: 500,
        responseCode: "INTERNAL_ERROR",
        message: "Internal server error.",
        retryable: true,
      }),
    );
  });

  return app;
}

const app = createApp();

/**
 * Worker entry point exposing HTTP handling and a placeholder Cron handler
 * wired in later tasks.
 *
 * Example:
 * ```ts
 * const res = await worker.fetch(new Request("https://example.com/api/health"));
 * ```
 */
const worker = {
  async fetch(request: Request, env?: AppEnv): Promise<Response> {
    const method = request.method.toUpperCase();
    const requestId = resolveRequestId(request.headers.get("X-Request-Id"));
    if (method === "TRACE" || method === "TRACK" || method === "CONNECT") {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 405,
          responseCode: "METHOD_NOT_ALLOWED",
          message: "Method not allowed.",
          retryable: false,
          details: { method },
        }),
        { Allow: "GET, HEAD" },
      );
    }
    return app.fetch(request, env ?? {});
  },

  async scheduled(): Promise<void> {
    // Scheduled maintenance jobs are registered in Task 7.
  },
};

export default worker;
