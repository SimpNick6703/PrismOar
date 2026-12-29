import { parseBoolean, parseRecord } from "./runtime-guards.js";

/**
 * Per-scope attribute selection flags for OTLP turn span export.
 */
export interface OtlpExportFields {
  readonly model: boolean;
  readonly tokens: boolean;
  readonly routing: boolean;
  readonly content: boolean;
}

/**
 * Per-user OTLP privacy and export policy across platform and custom destinations.
 */
export interface UserOtlpPreferences {
  readonly platformOptOut: boolean;
  readonly platformFields: OtlpExportFields;
  readonly userFields: OtlpExportFields;
}

export const DEFAULT_PLATFORM_OTLP_FIELDS: OtlpExportFields = {
  model: true,
  tokens: true,
  routing: true,
  content: false,
};

export const DEFAULT_USER_OTLP_FIELDS: OtlpExportFields = {
  model: true,
  tokens: true,
  routing: true,
  content: true,
};

export const DEFAULT_USER_OTLP_PREFERENCES: UserOtlpPreferences = {
  platformOptOut: false,
  platformFields: DEFAULT_PLATFORM_OTLP_FIELDS,
  userFields: DEFAULT_USER_OTLP_FIELDS,
};

/**
 * Parses an OTLP field-selection object or JSON string, falling back per field
 * to `fallback` when absent or invalid.
 *
 * Example:
 * ```ts
 * parseOtlpExportFields('{"content":true}', DEFAULT_PLATFORM_OTLP_FIELDS);
 * ```
 */
export function parseOtlpExportFields(
  raw: unknown,
  fallback: OtlpExportFields,
): OtlpExportFields {
  let candidate: unknown = raw;
  if (typeof raw === "string") {
    try {
      candidate = JSON.parse(raw) as unknown;
    } catch {
      return fallback;
    }
  }
  const rec = parseRecord(candidate);
  if (rec === null) {
    return fallback;
  }
  return {
    model: parseBoolean(rec["model"]) ?? fallback.model,
    tokens: parseBoolean(rec["tokens"]) ?? fallback.tokens,
    routing: parseBoolean(rec["routing"]) ?? fallback.routing,
    content: parseBoolean(rec["content"]) ?? fallback.content,
  };
}

/**
 * Returns true when `endpointUrl` resolves to `langfuse.com` or any subdomain
 * of `langfuse.com` (exact hostname suffix match).
 *
 * Example:
 * ```ts
 * isLangfuseOtlpUrl("https://hipaa.cloud.langfuse.com/api/public/otel/v1/traces"); // true
 * ```
 */
export function isLangfuseOtlpUrl(endpointUrl: string): boolean {
  try {
    const parsed = new URL(endpointUrl.trim());
    const host = parsed.hostname.toLowerCase();
    return host === "langfuse.com" || host.endsWith(".langfuse.com");
  } catch {
    return false;
  }
}

export interface NormalizedAuthHeader {
  readonly value: string;
  readonly normalized: boolean;
}

const AUTH_SCHEME_PREFIX_RE = /^(?:Basic|Bearer)\s+/i;

/**
 * Normalizes an OTLP authorization header value. For Langfuse `Authorization`
 * headers containing a bare base64 key without a scheme prefix or whitespace,
 * automatically prepends `"Basic "`.
 *
 * Example:
 * ```ts
 * normalizeOtlpAuthHeader("https://cloud.langfuse.com/api/public/otel/v1/traces", "Authorization", "abc==");
 * // { value: "Basic abc==", normalized: true }
 * ```
 */
export function normalizeOtlpAuthHeader(
  endpointUrl: string,
  authHeaderName: string,
  rawValue: string,
): NormalizedAuthHeader {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    return { value: "", normalized: false };
  }
  if (
    authHeaderName.trim().toLowerCase() === "authorization" &&
    isLangfuseOtlpUrl(endpointUrl) &&
    !AUTH_SCHEME_PREFIX_RE.test(trimmed) &&
    !/\s/.test(trimmed)
  ) {
    return { value: `Basic ${trimmed}`, normalized: true };
  }
  return { value: trimmed, normalized: false };
}
