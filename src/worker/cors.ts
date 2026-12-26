import { errorEnvelope } from "../shared/api-envelope.js";
import type { AppEnv } from "./env.js";
import { applySecurityHeaders, jsonResponse } from "./http-utils.js";
import { isAllowedOrigin } from "./security.js";

/**
 * Applies strict allow-listed CORS response headers when Origin is permitted.
 */
export function applyCorsHeaders(headers: Headers, origin: string | null, env: AppEnv): boolean {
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
  const existingVary = headers.get("Vary");
  if (existingVary === null || existingVary.trim().length === 0) {
    headers.set("Vary", "Origin");
  } else if (!existingVary.split(",").some((part) => part.trim().toLowerCase() === "origin")) {
    headers.set("Vary", `${existingVary}, Origin`);
  }
  return true;
}

/**
 * Handles CORS preflight OPTIONS requests with strict origin validation and security headers.
 */
export function handleCorsPreflight(
  requestId: string,
  origin: string | null,
  env: AppEnv,
): Response {
  const headers = new Headers();
  const allowed = applyCorsHeaders(headers, origin, env);
  if (!allowed) {
    const deniedRes = jsonResponse<null>(
      requestId,
      errorEnvelope({
        requestId,
        statusCode: 403,
        responseCode: "CORS_ORIGIN_DENIED",
        message: "Origin is not allowed.",
        retryable: false,
      }),
    );
    applySecurityHeaders(deniedRes.headers, requestId);
    return deniedRes;
  }
  applySecurityHeaders(headers, requestId);
  headers.set("Access-Control-Allow-Methods", "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS");
  headers.set(
    "Access-Control-Allow-Headers",
    "Content-Type, X-CSRF-Token, X-Request-Id, Idempotency-Key, Authorization",
  );
  headers.set("Access-Control-Max-Age", "600");
  return new Response(null, { status: 204, headers });
}
