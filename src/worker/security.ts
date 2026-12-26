import { sha256Hex } from "./crypto.js";

const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const PORT = "(?::(?:6553[0-5]|655[0-2]\\d|65[0-4]\\d{2}|6[0-4]\\d{3}|[1-5]\\d{4}|[1-9]\\d{0,3}))?";

// Matches localhost, 127.0.0.0/8, [::1], 10.0.0.0/8, 172.16.0.0/12, and 192.168.0.0/16.
const LOCAL_NETWORK_ORIGIN_RE = new RegExp(
  `^https?:\\/\\/(?:localhost|\\[::1\\]|127\\.${OCTET}\\.${OCTET}\\.${OCTET}|10\\.${OCTET}\\.${OCTET}\\.${OCTET}|172\\.(?:1[6-9]|2\\d|3[01])\\.${OCTET}\\.${OCTET}|192\\.168\\.${OCTET}\\.${OCTET})${PORT}$`,
  "i",
);

const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const PRIVATE_HOST_RE =
  /^(?:localhost|.*\.local|.*\.localhost|127\..*|10\..*|192\.168\..*|169\.254\..*|172\.(?:1[6-9]|2\d|3[01])\..*)$/i;

const SENSITIVE_KEY_RE =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|csrf|x-csrf-token|x-sarvam-key|api[-_]?key|secret|token|password|client[-_]?secret|ciphertext)$/i;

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

/**
 * Validates whether a request Origin is allowed for CORS echo and credentialed requests.
 *
 * TODO(security): Set ALLOW_LOCAL_CORS=false in hardened single-origin deployments
 * where local/LAN cross-origin access is not required.
 *
 * Example:
 * ```ts
 * isAllowedOrigin("http://localhost:5173", "https://prismoar.example.com", true); // true
 * ```
 */
export function isAllowedOrigin(
  origin: string | null,
  appOrigin: string,
  allowLocalOrigins = true,
): boolean {
  if (origin === null || origin.length === 0 || origin === "null") {
    return false;
  }
  const normalizedApp = appOrigin.trim().replace(/\/$/, "");
  if (normalizedApp.length > 0 && origin === normalizedApp) {
    return true;
  }
  if (allowLocalOrigins && isLocalNetworkOrigin(origin)) {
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
  const hostname = parsed.hostname.toLowerCase();
  if (
    hostname.length === 0 ||
    hostname.startsWith("[") ||
    IPV4_LITERAL_RE.test(hostname) ||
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

/**
 * Escapes XML special characters before inserting dynamic context inside XML prompt tags.
 *
 * Example:
 * ```ts
 * escapeXmlText("<a>&\"b\"</a>"); // "&lt;a&gt;&amp;&quot;b&quot;&lt;/a&gt;"
 * ```
 */
export function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function redactValue(value: unknown, depth: number): unknown {
  if (depth > 6 || value === null || value === undefined) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactValue(v, depth + 1);
      }
    }
    return out;
  }
  return value;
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
  return redactValue(record, 0) as Record<string, unknown>;
}
