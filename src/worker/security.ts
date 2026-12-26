import { sha256Hex } from "./crypto.js";

const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const PORT = "(?::(?:6553[0-5]|655[0-2]\\d|65[0-4]\\d{2}|6[0-4]\\d{3}|[1-5]\\d{4}|[1-9]\\d{0,3}))?";

// Matches localhost, 127.0.0.0/8, [::1], 10.0.0.0/8, 172.16.0.0/12, and 192.168.0.0/16.
const LOCAL_NETWORK_ORIGIN_RE = new RegExp(
  `^https?:\\/\\/(?:localhost|\\[::1\\]|127\\.${OCTET}\\.${OCTET}\\.${OCTET}|10\\.${OCTET}\\.${OCTET}\\.${OCTET}|172\\.(?:1[6-9]|2\\d|3[01])\\.${OCTET}\\.${OCTET}|192\\.168\\.${OCTET}\\.${OCTET})${PORT}$`,
  "i",
);

const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const NUMERIC_HOST_RE = /^(?:\d+|0x[0-9a-f]+)(?:\.(?:\d+|0x[0-9a-f]+))*$/i;
const PRIVATE_HOST_RE =
  /^(?:localhost|.*\.(?:localhost|local|internal|localdomain|home\.arpa|arpa|lan|home|corp|intranet|private)|0\..*|127\..*|10\..*|192\.168\..*|169\.254\..*|172\.(?:1[6-9]|2\d|3[01])\..*|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\..*)$/i;

const MAX_REDACT_DEPTH = 6;

const BENIGN_KEY_NAMES = new Set<string>([
  "input_tokens",
  "output_tokens",
  "total_tokens",
  "max_tokens",
  "token_estimate",
  "token_count",
  "tokens_used",
  "token_limit",
  "tokenizer",
  "tokenizer_version",
]);

const SENSITIVE_KEY_TOKENS = new Set<string>([
  "authorization",
  "cookie",
  "cookies",
  "csrf",
  "apikey",
  "secret",
  "secrets",
  "token",
  "password",
  "passwd",
  "pwd",
  "credential",
  "credentials",
  "ciphertext",
  "stack",
  "stacktrace",
  "bearer",
  "jwt",
  "passphrase",
  "sessionid",
]);

const STACK_TRACE_RE = /\r?\n[ \t]*at[ \t]+\S+/;
const AUTH_SCHEME_VALUE_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const JWT_VALUE_RE = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g;
const API_KEY_VALUE_RE =
  /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16})\b/g;

/**
 * Returns true when an Origin header matches localhost, loopback, or an RFC1918 LAN IP.
 *
 * Example:
 * ```ts
 * isLocalNetworkOrigin("http://192.168.1.25:5173"); // true
 * ```
 */
export function isLocalNetworkOrigin(origin: string): boolean {
  return LOCAL_NETWORK_ORIGIN_RE.test(origin);
}

export interface CorsOriginConfig {
  readonly appOrigin: string;
  readonly environment: string | undefined;
  readonly allowedOriginsCsv?: string | undefined;
}

function parseOriginList(rawCsv: string | undefined): ReadonlySet<string> {
  if (rawCsv === undefined || rawCsv.trim().length === 0) {
    return new Set<string>();
  }
  const normalized = rawCsv
    .split(",")
    .map((item) => item.trim().replace(/\/$/, ""))
    .filter((item) => item.length > 0 && item !== "null");
  return new Set<string>(normalized);
}

/**
 * Validates whether a request Origin is allowed for CORS echo and credentialed requests.
 * Exact APP_ORIGIN and CORS_ALLOWED_ORIGINS entries are always allowed.
 * Localhost and RFC1918 LAN regex origins are allowed ONLY when ENVIRONMENT === "development".
 *
 * Example:
 * ```ts
 * isAllowedOrigin("http://localhost:5173", {
 *   appOrigin: "https://prismoar.example.com",
 *   environment: "development",
 * }); // true
 * ```
 */
export function isAllowedOrigin(
  origin: string | null,
  config: CorsOriginConfig,
): boolean {
  if (origin === null || origin.length === 0 || origin === "null") {
    return false;
  }
  const normalizedOrigin = origin.trim().replace(/\/$/, "");
  const normalizedApp = config.appOrigin.trim().replace(/\/$/, "");
  if (normalizedApp.length > 0 && normalizedOrigin === normalizedApp) {
    return true;
  }
  if (parseOriginList(config.allowedOriginsCsv).has(normalizedOrigin)) {
    return true;
  }
  if (config.environment === "development" && isLocalNetworkOrigin(normalizedOrigin)) {
    return true;
  }
  return false;
}

/**
 * Enforces HTTPS on port 443 without credentials, IP literals, or private/loopback targets.
 *
 * Example:
 * ```ts
 * const url = assertSafeHttpsUrl("https://api.sarvam.ai/v2");
 * ```
 */
export function assertSafeHttpsUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid URL format.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Only HTTPS URLs are permitted.");
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new Error("URL credentials are forbidden.");
  }
  if (parsed.port.length > 0 && parsed.port !== "443") {
    throw new Error("Only standard HTTPS port 443 is permitted.");
  }
  const rawHostname = parsed.hostname.toLowerCase();
  if (rawHostname.startsWith("[") || rawHostname.includes(":")) {
    throw new Error("Target host is not permitted.");
  }
  const hostname = rawHostname.replace(/\.+$/, "");
  if (
    hostname.length === 0 ||
    hostname.startsWith(".") ||
    hostname.includes("..") ||
    !hostname.includes(".") ||
    IPV4_LITERAL_RE.test(hostname) ||
    NUMERIC_HOST_RE.test(hostname) ||
    PRIVATE_HOST_RE.test(hostname)
  ) {
    throw new Error("Target host is not permitted.");
  }
  return parsed;
}

/**
 * Verifies an Authorization Bearer header against an expected secret in constant time.
 *
 * Example:
 * ```ts
 * const ok = await verifyBearerSecret(request.headers.get("Authorization"), env.API_AUTH_SECRET);
 * ```
 */
export async function verifyBearerSecret(
  authHeader: string | null,
  expectedSecret: string,
): Promise<boolean> {
  if (authHeader === null || expectedSecret.length === 0) {
    return false;
  }
  if (!authHeader.startsWith("Bearer ")) {
    return false;
  }
  const presented = authHeader.slice("Bearer ".length).trim();
  if (presented.length === 0) {
    return false;
  }
  const [presentedHash, expectedHash] = await Promise.all([
    sha256Hex(presented),
    sha256Hex(expectedSecret),
  ]);
  if (presentedHash.length !== expectedHash.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < presentedHash.length; i += 1) {
    diff |= presentedHash.charCodeAt(i) ^ expectedHash.charCodeAt(i);
  }
  return diff === 0;
}

const XML_ESCAPE_MAP: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};
const XML_ESCAPE_RE = /[&<>"']/g;

/**
 * Escapes XML special characters before inserting dynamic context inside XML prompt tags.
 *
 * Example:
 * ```ts
 * escapeXmlText("<a>&\"b\"</a>"); // "&lt;a&gt;&amp;&quot;b&quot;&lt;/a&gt;"
 * ```
 */
export function escapeXmlText(value: string): string {
  return value.replace(XML_ESCAPE_RE, (ch) => XML_ESCAPE_MAP[ch] ?? ch);
}

/**
 * Returns true when a key name represents a credential, secret, auth header, or stack trace.
 * Matches compound, snake_case, kebab-case, camelCase, and dot-namespaced keys while
 * preserving benign telemetry counters such as input_tokens and token_estimate.
 */
export function isSensitiveKey(key: string): boolean {
  const normalized = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  const tokens = normalized.split(/[^a-z0-9]+/).filter((t) => t.length > 0);
  if (tokens.length === 0) {
    return false;
  }
  const canonical = tokens.join("_");
  if (BENIGN_KEY_NAMES.has(canonical)) {
    return false;
  }
  const lastSegment = tokens[tokens.length - 1];
  if (lastSegment !== undefined && BENIGN_KEY_NAMES.has(lastSegment)) {
    return false;
  }
  if (tokens.length >= 2) {
    const tailPair = `${tokens[tokens.length - 2]}_${tokens[tokens.length - 1]}`;
    if (BENIGN_KEY_NAMES.has(tailPair)) {
      return false;
    }
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined) {
      continue;
    }
    if (SENSITIVE_KEY_TOKENS.has(token)) {
      return true;
    }
    const next = tokens[i + 1];
    if (next !== undefined) {
      if (
        (token === "api" && next === "key") ||
        (token === "private" && next === "key") ||
        (token === "sarvam" && next === "key") ||
        (token === "auth" && (next === "header" || next === "value" || next === "key"))
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Scrubs embedded credentials (Bearer/Basic tokens, JWTs, API key prefixes) and
 * multi-line stack traces from arbitrary string values.
 */
export function redactString(value: string): string {
  if (STACK_TRACE_RE.test(value)) {
    return "[REDACTED]";
  }
  return value
    .replace(AUTH_SCHEME_VALUE_RE, "$1 [REDACTED]")
    .replace(JWT_VALUE_RE, "[REDACTED]")
    .replace(API_KEY_VALUE_RE, "[REDACTED]");
}

function redactValue(value: unknown, depth: number, ancestors: Set<object>): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string") {
    return redactString(value);
  }
  if (typeof value !== "object") {
    return value;
  }
  if (depth > MAX_REDACT_DEPTH) {
    return "[TRUNCATED]";
  }
  if (ancestors.has(value)) {
    return "[CIRCULAR]";
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactValue(item, depth + 1, ancestors));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactValue(v, depth + 1, ancestors);
      }
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Recursively replaces sensitive credential fields with "[REDACTED]" prior to logging.
 *
 * Example:
 * ```ts
 * redactObject({ route: "/api/health", authorization: "Bearer abc" });
 * ```
 */
export function redactObject(record: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return redactValue(record, 0, new Set<object>()) as Record<string, unknown>;
}
