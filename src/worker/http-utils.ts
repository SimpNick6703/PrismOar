import type { Context } from "hono";
import { errorEnvelope, type ApiEnvelope } from "../shared/api-envelope.js";
import { loadSession, verifyCsrfAndOrigin, type SessionInfo } from "./auth.js";
import type { AppEnv } from "./env.js";
export {
  DEFAULT_USER_AGENT,
  RESERVED_OUTBOUND_HEADERS,
  cancelResponseBody,
  clampOutboundTimeoutMs,
  isReservedOutboundHeader,
  safeFetch,
  type SafeFetchOptions,
} from "./outbound-fetch.js";

export interface AppVariables {
  requestId: string;
}

export type AppContext = Context<{ Bindings: AppEnv; Variables: AppVariables }>;

const CSP_BASE_PREFIX = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: https://cdn.discordapp.com https://avatars.githubusercontent.com",
  "font-src 'self'",
].join("; ");

const CSP_BASE_SUFFIX = [
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join("; ");

const DEFAULT_CSP_HEADER = `${CSP_BASE_PREFIX}; connect-src 'self'; ${CSP_BASE_SUFFIX}`;

/**
 * Builds the strict Content Security Policy without unsafe script directives
 * or wildcard HTTPS connect-src origins.
 */
export function buildCspHeader(extraConnectOrigins: readonly string[] = []): string {
  if (extraConnectOrigins.length === 0) {
    return DEFAULT_CSP_HEADER;
  }
  const connectSources = ["'self'", ...extraConnectOrigins].join(" ");
  return `${CSP_BASE_PREFIX}; connect-src ${connectSources}; ${CSP_BASE_SUFFIX}`;
}

export const STRICT_TRANSPORT_SECURITY_HEADER = "max-age=31536000; includeSubDomains";

/**
 * Applies baseline security headers and request correlation ID to a response.
 */
export function applySecurityHeaders(headers: Headers, requestId: string): void {
  headers.set("X-Request-Id", requestId);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  headers.set("Strict-Transport-Security", STRICT_TRANSPORT_SECURITY_HEADER);
  headers.set("Cache-Control", "no-store");
  headers.set("Content-Security-Policy", DEFAULT_CSP_HEADER);
}

/**
 * Serializes an ApiEnvelope with JSON Content-Type and optional extra headers.
 * Baseline security headers are applied once by global middleware.
 */
export function jsonResponse<TData>(
  _requestId: string,
  payload: ApiEnvelope<TData>,
  extraHeaders?: Readonly<Record<string, string>>,
): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
  });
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

/**
 * Loads the active authenticated session or returns a typed 401 ApiEnvelope Response.
 */
export async function requireSession(
  c: AppContext,
): Promise<{ readonly ok: true; readonly session: SessionInfo; readonly db: D1Database } | { readonly ok: false; readonly response: Response }> {
  const requestId = c.get("requestId");
  if (c.env.DB === undefined) {
    return {
      ok: false,
      response: jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 401,
          responseCode: "UNAUTHENTICATED",
          message: "Sign in required.",
          retryable: false,
        }),
      ),
    };
  }
  const session = await loadSession(c.req.raw, c.env.DB);
  if (session === null) {
    return {
      ok: false,
      response: jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 401,
          responseCode: "UNAUTHENTICATED",
          message: "Sign in required.",
          retryable: false,
        }),
      ),
    };
  }
  return { ok: true, session, db: c.env.DB };
}

/**
 * Requires an active session whose effectiveRole is "admin" (so View As User receives 403).
 */
export async function requireAdmin(
  c: AppContext,
): Promise<{ readonly ok: true; readonly session: SessionInfo; readonly db: D1Database } | { readonly ok: false; readonly response: Response }> {
  const auth = await requireSession(c);
  if (!auth.ok) {
    return auth;
  }
  if (auth.session.effectiveRole !== "admin") {
    const requestId = c.get("requestId");
    return {
      ok: false,
      response: jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 403,
          responseCode: "FORBIDDEN",
          message: "Admin role required.",
          retryable: false,
        }),
      ),
    };
  }
  return auth;
}

/**
 * Validates Origin and X-CSRF-Token against the active session CSRF hash.
 */
export async function requireCsrf(
  c: AppContext,
  session: SessionInfo,
): Promise<Response | null> {
  const ok = await verifyCsrfAndOrigin(c.req.raw, c.env, session.csrfHash);
  if (!ok) {
    const requestId = c.get("requestId");
    return jsonResponse<null>(
      requestId,
      errorEnvelope({
        requestId,
        statusCode: 403,
        responseCode: "CSRF_INVALID",
        message: "CSRF validation failed.",
        retryable: false,
      }),
    );
  }
  return null;
}
