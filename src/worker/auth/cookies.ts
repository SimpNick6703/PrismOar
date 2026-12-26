export const SESSION_COOKIE = "__Host-session";
export const CSRF_COOKIE = "__Host-csrf";
export const OAUTH_STATE_COOKIE = "__Host-oauth-state";
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
export const OAUTH_STATE_TTL_SECONDS = 10 * 60;

/**
 * Formats a hardened Set-Cookie header compatible with __Host- prefix rules
 * (Path=/, no Domain attribute, Secure, SameSite=Lax).
 *
 * Example:
 * ```ts
 * buildSetCookie("__Host-session", token, 3600, true);
 * ```
 */
export function buildSetCookie(
  name: string,
  value: string,
  maxAgeSeconds: number,
  httpOnly: boolean,
): string {
  const parts = [
    `${name}=${value}`,
    "Path=/",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    "Secure",
    "SameSite=Lax",
  ];
  if (httpOnly) {
    parts.push("HttpOnly");
  }
  return parts.join("; ");
}

/**
 * Builds an expiring Set-Cookie header that clears a __Host- cookie.
 *
 * Example:
 * ```ts
 * clearCookie("__Host-session", true);
 * ```
 */
export function clearCookie(name: string, httpOnly: boolean): string {
  return buildSetCookie(name, "", 0, httpOnly);
}

/**
 * Parses an HTTP Cookie request header into a Map of name -> raw value.
 *
 * Example:
 * ```ts
 * const cookies = parseCookieHeader(request.headers.get("Cookie"));
 * ```
 */
export function parseCookieHeader(header: string | null): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  if (header === null || header.length === 0) {
    return map;
  }
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    const name = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (name.length > 0) {
      map.set(name, val);
    }
  }
  return map;
}
