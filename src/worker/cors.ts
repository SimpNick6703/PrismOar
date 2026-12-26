import { errorEnvelope } from "../shared/api-envelope.js";
import type { AppEnv } from "./env.js";
import { applySecurityHeaders, jsonResponse } from "./http-utils.js";
import { isAllowedOrigin } from "./security.js";

/**
 * Applies CORS headers to a response when the request Origin is explicitly allowed.
 *
 * Example:
 * ```ts
 * applyCorsHeaders(response.headers, origin, env);
 * ```
 */
export function applyCorsHeaders(
  headers: Headers,
  origin: string | null,
  env: AppEnv,
): boolean {
  if (origin === null) {
    return false;
  }
  if (
    !isAllowedOrigin(origin, {
      appOrigin: env.APP_ORIGIN ?? "",
      environment: env.ENVIRONMENT,
      allowedOriginsCsv: env.CORS_ALLOWED_ORIGINS,
    })
  ) {
    return false;
  }
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Allow-Credentials", "true");
  headers.set("Vary", "Origin");
  return true;
}

/**
 * Handles CORS preflight OPTIONS requests, rejecting disallowed origins with 403.
 *
 * Example:
 * ```ts
 * return handleCorsPreflight(requestId, origin, c.env);
 * ```
 */
export function handleCorsPreflight(
  requestId: string,
  origin: string | null,
  env: AppEnv,
): Response {
  const headers = new Headers();
  applySecurityHeaders(headers, requestId);
  const allowed = applyCorsHeaders(headers, origin, env);
  if (!allowed) {
    return jsonResponse<null>(
      requestId,
      errorEnvelope({
        requestId,
        statusCode: 403,
        responseCode: "CORS_ORIGIN_DENIED",
        message: "Origin is not allowed.",
        retryable: false,
      }),
    );
  }
  headers.set("Access-Control-Allow-Methods", "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS");
  headers.set(
    "Access-Control-Allow-Headers",
    "Content-Type, X-CSRF-Token, X-Request-Id, Idempotency-Key, Authorization",
  );
  headers.set("Access-Control-Max-Age", "600");
  return new Response(null, { status: 204, headers });
}
