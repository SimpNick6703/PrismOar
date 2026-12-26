import { generateOpaqueToken, sha256Hex } from "../crypto.js";
import type { AppEnv } from "../env.js";
import type { ExternalIdentity } from "../providers/auth/provider.js";
import { computeEffectiveRole, type AppRole, type PreviewRole } from "../rbac.js";
import { isAllowedOrigin } from "../security.js";
import {
  CSRF_COOKIE,
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  parseCookieHeader,
} from "./cookies.js";

export interface SessionInfo {
  readonly tokenHash: string;
  readonly userId: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly actualRole: AppRole;
  readonly effectiveRole: AppRole;
  readonly previewRole: PreviewRole;
  readonly csrfHash: string;
  readonly expiresAt: number;
}

/**
 * Verifies exact Origin allowance and matching __Host-csrf cookie + X-CSRF-Token header.
 *
 * Example:
 * ```ts
 * const ok = await verifyCsrfAndOrigin(request, env);
 * ```
 */
export async function verifyCsrfAndOrigin(
  request: Request,
  env: AppEnv,
  expectedCsrfHash?: string,
): Promise<boolean> {
  const origin = request.headers.get("Origin");
  if (
    !isAllowedOrigin(origin, {
      appOrigin: env.APP_ORIGIN ?? "",
      environment: env.ENVIRONMENT,
      allowedOriginsCsv: env.CORS_ALLOWED_ORIGINS,
    })
  ) {
    return false;
  }
  const cookies = parseCookieHeader(request.headers.get("Cookie"));
  const cookieToken = cookies.get(CSRF_COOKIE) ?? "";
  const headerToken = request.headers.get("X-CSRF-Token") ?? "";
  if (cookieToken.length === 0 || headerToken.length === 0 || cookieToken !== headerToken) {
    return false;
  }
  if (expectedCsrfHash !== undefined) {
    const hash = await sha256Hex(headerToken);
    return hash === expectedCsrfHash;
  }
  return true;
}

/**
 * Loads the authenticated session from D1 using the __Host-session cookie.
 *
 * Example:
 * ```ts
 * const session = await loadSession(request, db);
 * ```
 */
export async function loadSession(
  request: Request,
  db: D1Database,
): Promise<SessionInfo | null> {
  const cookies = parseCookieHeader(request.headers.get("Cookie"));
  const rawToken = cookies.get(SESSION_COOKIE);
  if (rawToken === undefined || rawToken.length < 20) {
    return null;
  }
  const tokenHash = await sha256Hex(rawToken);
  const now = Date.now();

  const row = await db
    .prepare(
      `SELECT s.token_hash, s.user_id, s.csrf_hash, s.preview_role, s.expires_at,
              u.display_name, u.avatar_url
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?`,
    )
    .bind(tokenHash, now)
    .first<{
      token_hash: string;
      user_id: string;
      csrf_hash: string;
      preview_role: PreviewRole;
      expires_at: number;
      display_name: string;
      avatar_url: string | null;
    }>();

  if (row === null) {
    return null;
  }

  const adminRow = await db
    .prepare(
      `SELECT 1 AS is_admin
       FROM user_identities ui
       JOIN admin_allowlist aa
         ON aa.provider = ui.provider AND aa.provider_user_id = ui.provider_user_id
       WHERE ui.user_id = ?
       LIMIT 1`,
    )
    .bind(row.user_id)
    .first<{ is_admin: number }>();

  const actualRole: AppRole = adminRow !== null ? "admin" : "user";
  const previewRole: PreviewRole = row.preview_role === "user" ? "user" : null;
  const effectiveRole = computeEffectiveRole(actualRole, previewRole);

  return {
    tokenHash: row.token_hash,
    userId: row.user_id,
    displayName: row.display_name,
    avatarUrl: row.avatar_url,
    actualRole,
    effectiveRole,
    previewRole,
    csrfHash: row.csrf_hash,
    expiresAt: row.expires_at,
  };
}

/**
 * Upserts a user for a verified OAuth identity and creates a fresh D1 session + CSRF pair.
 */
export async function createSessionForIdentity(
  db: D1Database,
  identity: ExternalIdentity,
  nowMs: number,
): Promise<{ readonly rawSession: string; readonly rawCsrf: string }> {
  const existingIdentity = await db
    .prepare(`SELECT user_id FROM user_identities WHERE provider = ? AND provider_user_id = ?`)
    .bind(identity.provider, identity.providerUserId)
    .first<{ user_id: string }>();

  const userId = existingIdentity?.user_id ?? `usr_${crypto.randomUUID()}`;
  const rawSession = generateOpaqueToken();
  const rawCsrf = generateOpaqueToken();
  const [sessionHash, csrfHash] = await Promise.all([
    sha256Hex(rawSession),
    sha256Hex(rawCsrf),
  ]);
  const sessionExpiresAt = nowMs + SESSION_TTL_SECONDS * 1000;

  if (existingIdentity === null) {
    await db.batch([
      db
        .prepare(
          `INSERT INTO users (id, display_name, avatar_url, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .bind(userId, identity.displayName, identity.avatarUrl, nowMs, nowMs),
      db
        .prepare(
          `INSERT INTO user_identities (provider, provider_user_id, user_id, created_at)
           VALUES (?, ?, ?, ?)`,
        )
        .bind(identity.provider, identity.providerUserId, userId, nowMs),
      db
        .prepare(
          `INSERT INTO sessions (token_hash, user_id, csrf_hash, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .bind(sessionHash, userId, csrfHash, sessionExpiresAt, nowMs),
    ]);
  } else {
    await db.batch([
      db
        .prepare(`UPDATE users SET display_name = ?, avatar_url = ?, updated_at = ? WHERE id = ?`)
        .bind(identity.displayName, identity.avatarUrl, nowMs, userId),
      db
        .prepare(
          `INSERT INTO sessions (token_hash, user_id, csrf_hash, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .bind(sessionHash, userId, csrfHash, sessionExpiresAt, nowMs),
    ]);
  }

  return { rawSession, rawCsrf };
}
