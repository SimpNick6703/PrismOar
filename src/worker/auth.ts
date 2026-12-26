import { parseRecord } from "../shared/runtime-guards.js";
import { generateOpaqueToken, sha256Hex } from "./crypto.js";
import type { AppEnv } from "./env.js";
import { safeFetch } from "./outbound-fetch.js";
import { discordAuthProvider } from "./providers/auth/discord.js";
import { githubAuthProvider } from "./providers/auth/github.js";
import type {
  AuthProvider,
  ExternalIdentity,
  OAuthProviderConfig,
} from "./providers/auth/provider.js";
import { createAuthRegistry } from "./providers/auth/registry.js";
import { computeEffectiveRole, type AppRole, type PreviewRole } from "./rbac.js";
import { assertSafeHttpsUrl, isAllowedOrigin } from "./security.js";

export const SESSION_COOKIE = "__Host-session";
export const CSRF_COOKIE = "__Host-csrf";
export const OAUTH_STATE_COOKIE = "__Host-oauth-state";
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
export const OAUTH_STATE_TTL_SECONDS = 10 * 60;

export interface AdminIdentityRef {
  readonly provider: string;
  readonly providerUserId: string;
}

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

const BUILTIN_PROVIDERS: readonly AuthProvider[] = [
  discordAuthProvider,
  githubAuthProvider,
];

export const AUTH_REGISTRY = createAuthRegistry(BUILTIN_PROVIDERS);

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

/**
 * Parses comma-separated "<provider>:<provider_user_id>" admin bootstrap entries.
 *
 * Example:
 * ```ts
 * parseInitialAdminIdentities("discord:12345, github:67890");
 * ```
 */
export function parseInitialAdminIdentities(raw: string | undefined): readonly AdminIdentityRef[] {
  if (raw === undefined || raw.trim().length === 0) {
    return [];
  }
  const out: AdminIdentityRef[] = [];
  for (const item of raw.split(",")) {
    const trimmed = item.trim();
    const colon = trimmed.indexOf(":");
    if (colon <= 0 || colon === trimmed.length - 1) {
      continue;
    }
    const provider = trimmed.slice(0, colon).trim().toLowerCase();
    const providerUserId = trimmed.slice(colon + 1).trim();
    if (/^[a-z0-9-]+$/.test(provider) && /^[A-Za-z0-9_-]+$/.test(providerUserId)) {
      out.push({ provider, providerUserId });
    }
  }
  return out;
}

/**
 * Reads enabled and completely configured built-in OAuth provider configs from Worker env.
 *
 * Example:
 * ```ts
 * const providers = readOAuthConfigsFromEnv(env);
 * ```
 */
export function readOAuthConfigsFromEnv(env: AppEnv): readonly OAuthProviderConfig[] {
  const out: OAuthProviderConfig[] = [];
  const specs: readonly {
    readonly provider: AuthProvider;
    readonly enabled: string | undefined;
    readonly clientId: string | undefined;
    readonly clientSecret: string | undefined;
    readonly redirectUri: string | undefined;
  }[] = [
    {
      provider: discordAuthProvider,
      enabled: env.OAUTH_DISCORD_ENABLED,
      clientId: env.OAUTH_DISCORD_CLIENT_ID,
      clientSecret: env.OAUTH_DISCORD_CLIENT_SECRET,
      redirectUri: env.OAUTH_DISCORD_REDIRECT_URI,
    },
    {
      provider: githubAuthProvider,
      enabled: env.OAUTH_GITHUB_ENABLED,
      clientId: env.OAUTH_GITHUB_CLIENT_ID,
      clientSecret: env.OAUTH_GITHUB_CLIENT_SECRET,
      redirectUri: env.OAUTH_GITHUB_REDIRECT_URI,
    },
  ];

  for (const spec of specs) {
    if (spec.enabled === "false") {
      continue;
    }
    const clientId = spec.clientId?.trim() ?? "";
    const clientSecret = spec.clientSecret?.trim() ?? "";
    const redirectUri = spec.redirectUri?.trim() ?? "";
    if (clientId.length === 0 || clientSecret.length === 0 || redirectUri.length === 0) {
      continue;
    }
    out.push({
      id: spec.provider.id,
      displayName: spec.provider.displayName,
      enabled: true,
      authorizeUrl: spec.provider.defaultAuthorizeUrl,
      tokenUrl: spec.provider.defaultTokenUrl,
      userInfoUrl: spec.provider.defaultUserInfoUrl,
      scopes: spec.provider.defaultScopes,
      clientId,
      clientSecret,
      redirectUri,
      usePkce: true,
    });
  }
  return out;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Generates a PKCE S256 verifier and challenge pair using WebCrypto.
 *
 * Example:
 * ```ts
 * const { verifier, challenge } = await generatePkcePair();
 * ```
 */
export async function generatePkcePair(): Promise<{
  readonly verifier: string;
  readonly challenge: string;
}> {
  const verifier = generateOpaqueToken();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: bytesToBase64Url(new Uint8Array(digest)) };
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

export const INITIAL_ADMINS_SEEDED_KEY = "auth.initial_admins_seeded";

const seededAdminsByDb = new WeakMap<D1Database, Map<string, Promise<void>>>();

/**
 * Seeds INITIAL_ADMIN_IDENTITIES into D1 admin_allowlist at most once during initial bootstrap,
 * memoized per D1Database instance and normalized admin list for the lifetime of the isolate.
 *
 * Example:
 * ```ts
 * await seedInitialAdmins(db, env.INITIAL_ADMIN_IDENTITIES);
 * ```
 */
export async function seedInitialAdmins(
  db: D1Database,
  rawAdmins: string | undefined,
): Promise<void> {
  const admins = parseInitialAdminIdentities(rawAdmins);
  if (admins.length === 0) {
    return;
  }
  const cacheKey = admins
    .map((entry) => `${entry.provider}:${entry.providerUserId}`)
    .join(",");
  let byKey = seededAdminsByDb.get(db);
  if (byKey === undefined) {
    byKey = new Map<string, Promise<void>>();
    seededAdminsByDb.set(db, byKey);
  }
  const existingPromise = byKey.get(cacheKey);
  if (existingPromise !== undefined) {
    return existingPromise;
  }
  const seedPromise: Promise<void> = (async () => {
    const sentinel = await db
      .prepare(`SELECT key FROM app_settings WHERE key = ?1 LIMIT 1`)
      .bind(INITIAL_ADMINS_SEEDED_KEY)
      .first<{ key: string }>();
    if (sentinel !== null) {
      return;
    }

    const existing = await db
      .prepare(`SELECT COUNT(*) AS cnt FROM admin_allowlist`)
      .first<{ cnt: number }>();
    const now = Date.now();
    if ((existing?.cnt ?? 0) > 0) {
      await db
        .prepare(
          `INSERT OR IGNORE INTO app_settings (key, value_json, description, updated_by, updated_at)
           VALUES (?1, 'true', 'Marks one-time INITIAL_ADMIN_IDENTITIES bootstrap complete.', 'env', ?2)`,
        )
        .bind(INITIAL_ADMINS_SEEDED_KEY, now)
        .run();
      return;
    }

    const stmts: D1PreparedStatement[] = admins.map((entry) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO admin_allowlist (provider, provider_user_id, note, added_by, created_at)
           SELECT ?1, ?2, 'bootstrap', 'env', ?3
           WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE key = ?4)`,
        )
        .bind(entry.provider, entry.providerUserId, now, INITIAL_ADMINS_SEEDED_KEY),
    );
    stmts.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO app_settings (key, value_json, description, updated_by, updated_at)
           VALUES (?1, 'true', 'Marks one-time INITIAL_ADMIN_IDENTITIES bootstrap complete.', 'env', ?2)`,
        )
        .bind(INITIAL_ADMINS_SEEDED_KEY, now),
    );
    await db.batch(stmts);
  })().catch((err: unknown) => {
    if (byKey.get(cacheKey) === seedPromise) {
      byKey.delete(cacheKey);
    }
    throw err;
  });
  byKey.set(cacheKey, seedPromise);
  return seedPromise;
}

/**
 * Exchanges an OAuth authorization code for profile identity and discards
 * vendor access/refresh tokens immediately.
 *
 * Example:
 * ```ts
 * const identity = await exchangeOAuthCode(provider, config, code, verifier);
 * ```
 */
export async function exchangeOAuthCode(
  provider: AuthProvider,
  config: OAuthProviderConfig,
  code: string,
  pkceVerifier: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<ExternalIdentity> {
  const tokenUrl = assertSafeHttpsUrl(config.tokenUrl).toString();
  const userInfoUrl = assertSafeHttpsUrl(config.userInfoUrl).toString();

  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: config.redirectUri,
    client_id: config.clientId,
    client_secret: config.clientSecret,
  });
  if (pkceVerifier !== null && pkceVerifier.length > 0) {
    form.set("code_verifier", pkceVerifier);
  }

  const tokenJson = await safeFetch(
    tokenUrl,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
      timeoutMs: 8_000,
      fetchImpl,
    },
    async (tokenRes): Promise<Record<string, unknown>> => {
      if (!tokenRes.ok) {
        throw new Error(`OAuth token exchange failed (${tokenRes.status}).`);
      }
      const rawTokenJson: unknown = await tokenRes.json();
      const parsedTokenJson = parseRecord(rawTokenJson);
      if (parsedTokenJson === null) {
        throw new Error("OAuth provider returned a non-object token response.");
      }
      return parsedTokenJson;
    },
  );

  const accessToken =
    typeof tokenJson["access_token"] === "string" ? tokenJson["access_token"] : "";
  if (accessToken.length === 0) {
    throw new Error("OAuth provider returned no access token.");
  }

  return safeFetch(
    userInfoUrl,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
      timeoutMs: 8_000,
      fetchImpl,
    },
    async (infoRes): Promise<ExternalIdentity> => {
      if (!infoRes.ok) {
        throw new Error(`OAuth profile fetch failed (${infoRes.status}).`);
      }
      const rawProfileJson: unknown = await infoRes.json();
      const profileJson = parseRecord(rawProfileJson);
      if (profileJson === null) {
        throw new Error("OAuth provider returned a non-object profile response.");
      }
      return provider.mapProfile(profileJson);
    },
  );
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
              u.display_name, u.avatar_url,
              EXISTS(
                SELECT 1
                FROM user_identities ui
                JOIN admin_allowlist aa
                  ON aa.provider = ui.provider AND aa.provider_user_id = ui.provider_user_id
                WHERE ui.user_id = s.user_id
              ) AS is_admin
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?1 AND s.expires_at > ?2`,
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
      is_admin: number;
    }>();

  if (row === null) {
    return null;
  }

  const actualRole: AppRole = Number(row.is_admin) === 1 ? "admin" : "user";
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
