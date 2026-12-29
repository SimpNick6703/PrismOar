import type { Context } from "hono";
import { errorEnvelope, type ApiEnvelope } from "../shared/api-envelope.js";
import { parseRecord } from "../shared/runtime-guards.js";
import { loadSession, verifyCsrfAndOrigin, type SessionInfo } from "./auth.js";
import type { AppEnv } from "./env.js";
export {
  DEFAULT_USER_AGENT,
  RESERVED_OUTBOUND_HEADERS,
  cancelResponseBody,
  clampOutboundTimeoutMs,
  isReservedOutboundHeader,
  readBoundedResponseBytes,
  readBoundedResponseJson,
  safeFetch,
  type SafeFetchOptions,
} from "./outbound-fetch.js";

export interface AppVariables {
  requestId: string;
  userId?: string | undefined;
  actualRole?: string | undefined;
  effectiveRole?: string | undefined;
  responseCode?: string | undefined;
  debugInfo?: Record<string, unknown> | undefined;
}

export type AppContext = Context<{ Bindings: AppEnv; Variables: AppVariables }>;

/**
 * Records non-sensitive diagnostic metadata for persistence in request_logs.
 */
export function setDebugInfo(
  c: AppContext,
  info: Readonly<Record<string, unknown>>,
): void {
  const existing = c.get("debugInfo");
  c.set("debugInfo", existing !== undefined ? { ...existing, ...info } : { ...info });
}

const CSP_BASE_PREFIX = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: https://cdn.discordapp.com https://avatars.githubusercontent.com",
  "font-src 'self'",
  "media-src 'self' blob:",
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

const responseCodeMap = new WeakMap<Response, string>();

/**
 * Returns the tracked ApiEnvelope responseCode attached to a Response created by jsonResponse.
 */
export function getResponseCode(response: Response): string | undefined {
  return responseCodeMap.get(response);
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
  const response = new Response(JSON.stringify(payload), {
    status: payload.statusCode,
    headers,
  });
  if (payload.responseCode.length > 0) {
    responseCodeMap.set(response, payload.responseCode);
  }
  return response;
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
  c.set("userId", session.userId);
  c.set("actualRole", session.actualRole);
  c.set("effectiveRole", session.effectiveRole);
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

export type BoundedBytesResult =
  | { readonly ok: true; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly ok: false; readonly response: Response };

export type BoundedTextResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly response: Response };

export type BoundedJsonResult<T> =
  | { readonly ok: true; readonly data: T | null }
  | { readonly ok: false; readonly response: Response };

export type BoundedFormDataResult =
  | { readonly ok: true; readonly formData: FormData }
  | { readonly ok: false; readonly response: Response };

const JSON_TEXT_DECODER = new TextDecoder();

function payloadTooLargeResponse(requestId: string, maxBytes: number): Response {
  return jsonResponse<null>(
    requestId,
    errorEnvelope({
      requestId,
      statusCode: 413,
      responseCode: "PAYLOAD_TOO_LARGE",
      message: `Request body exceeds the ${maxBytes}-byte limit.`,
      retryable: false,
    }),
  );
}

function invalidRequestBodyResponse(requestId: string): Response {
  return jsonResponse<null>(
    requestId,
    errorEnvelope({
      requestId,
      statusCode: 400,
      responseCode: "INVALID_REQUEST_BODY",
      message: "Request body could not be read.",
      retryable: false,
    }),
  );
}

function invalidMultipartResponse(requestId: string): Response {
  return jsonResponse<null>(
    requestId,
    errorEnvelope({
      requestId,
      statusCode: 400,
      responseCode: "INVALID_MULTIPART",
      message: "Expected a valid multipart/form-data upload.",
      retryable: false,
    }),
  );
}

/**
 * Streams a multipart/form-data request body through a byte-counting TransformStream directly
 * into Response.formData() without buffering intermediate chunks or a merged Uint8Array.
 * Rejects oversized Content-Length or streamed payloads with HTTP 413 PAYLOAD_TOO_LARGE and
 * cancels the upstream stream immediately; returns HTTP 400 INVALID_MULTIPART on parse errors.
 */
export async function readBoundedFormData(
  c: AppContext,
  maxBytes: number,
): Promise<BoundedFormDataResult> {
  const requestId = c.get("requestId");
  const contentLengthHeader = c.req.header("Content-Length");
  if (contentLengthHeader !== undefined) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      return { ok: false, response: payloadTooLargeResponse(requestId, maxBytes) };
    }
  }

  const stream = c.req.raw.body;
  if (stream === null) {
    return { ok: false, response: invalidMultipartResponse(requestId) };
  }

  let totalBytes = 0;
  let limitExceeded = false;
  const limitError = new Error("PAYLOAD_TOO_LARGE");

  const byteCounter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        limitExceeded = true;
        controller.error(limitError);
        return;
      }
      controller.enqueue(chunk);
    },
  });

  const pipePromise = stream.pipeTo(byteCounter.writable).catch(() => {
    // Handled via limitExceeded / formData() rejection so upstream cancel errors never leak.
  });

  const contentType = c.req.header("Content-Type") ?? "";
  try {
    const boundedResponse =
      contentType.length > 0
        ? new Response(byteCounter.readable, { headers: { "Content-Type": contentType } })
        : new Response(byteCounter.readable);
    const formData = await boundedResponse.formData();
    await pipePromise;
    return { ok: true, formData };
  } catch {
    if (!limitExceeded) {
      try {
        await byteCounter.readable.cancel();
      } catch {
        // Ignore cancel errors on already-locked or errored streams.
      }
    }
    await pipePromise;
    if (limitExceeded) {
      return { ok: false, response: payloadTooLargeResponse(requestId, maxBytes) };
    }
    return { ok: false, response: invalidMultipartResponse(requestId) };
  }
}

/**
 * Reads raw request body bytes while enforcing a strict streaming byte limit.
 * Checks Content-Length first and cancels the incoming ReadableStream immediately
 * with HTTP 413 PAYLOAD_TOO_LARGE when streamed bytes exceed maxBytes.
 */
export async function readBoundedBytes(
  c: AppContext,
  maxBytes: number,
): Promise<BoundedBytesResult> {
  const requestId = c.get("requestId");
  const contentLengthHeader = c.req.header("Content-Length");
  if (contentLengthHeader !== undefined) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      return { ok: false, response: payloadTooLargeResponse(requestId, maxBytes) };
    }
  }

  const stream = c.req.raw.body;
  if (stream === null) {
    return { ok: true, bytes: new Uint8Array(0) };
  }

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value === undefined || value.byteLength === 0) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancel errors from disconnected streams; still enforce 413.
        }
        return { ok: false, response: payloadTooLargeResponse(requestId, maxBytes) };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, response: invalidRequestBodyResponse(requestId) };
  } finally {
    reader.releaseLock();
  }

  if (totalBytes === 0) {
    return { ok: true, bytes: new Uint8Array(0) };
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return { ok: true, bytes: merged };
}

/**
 * Reads a UTF-8 request body while enforcing a strict byte limit.
 * Rejects with HTTP 413 PAYLOAD_TOO_LARGE when Content-Length or streamed bytes exceed maxBytes.
 */
export async function readBoundedText(
  c: AppContext,
  maxBytes: number,
): Promise<BoundedTextResult> {
  const bounded = await readBoundedBytes(c, maxBytes);
  if (!bounded.ok) {
    return bounded;
  }
  if (bounded.bytes.byteLength === 0) {
    return { ok: true, text: "" };
  }
  return { ok: true, text: JSON_TEXT_DECODER.decode(bounded.bytes) };
}

/**
 * Reads and parses a JSON request body while enforcing a strict byte limit.
 * Rejects with HTTP 413 PAYLOAD_TOO_LARGE when Content-Length or streamed bytes exceed maxBytes.
 * Returns { ok: true, data: null } for empty or malformed JSON so route validators keep 400 behavior.
 */
export async function readBoundedJson(
  c: AppContext,
  maxBytes: number,
): Promise<BoundedJsonResult<unknown>> {
  const bounded = await readBoundedText(c, maxBytes);
  if (!bounded.ok) {
    return bounded;
  }
  if (bounded.text.trim().length === 0) {
    return { ok: true, data: null };
  }
  try {
    return { ok: true, data: JSON.parse(bounded.text) as unknown };
  } catch {
    return { ok: true, data: null };
  }
}

/**
 * Reads and parses a JSON object request body while enforcing a strict byte limit.
 * Returns { ok: true, data: null } for empty, malformed, array, or primitive JSON payloads.
 */
export async function readBoundedJsonRecord(
  c: AppContext,
  maxBytes: number,
): Promise<BoundedJsonResult<Record<string, unknown>>> {
  const parsed = await readBoundedJson(c, maxBytes);
  if (!parsed.ok) {
    return parsed;
  }
  return { ok: true, data: parseRecord(parsed.data) };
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
