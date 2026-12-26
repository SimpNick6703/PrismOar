import type { Hono } from "hono";
import { errorEnvelope, okEnvelope } from "../../shared/api-envelope.js";
import {
  AUTH_REGISTRY,
  CSRF_COOKIE,
  OAUTH_STATE_COOKIE,
  OAUTH_STATE_TTL_SECONDS,
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  buildSetCookie,
  clearCookie,
  exchangeOAuthCode,
  generatePkcePair,
  parseCookieHeader,
  readOAuthConfigsFromEnv,
  seedInitialAdmins,
  verifyCsrfAndOrigin,
} from "../auth.js";
import { generateOpaqueToken, sha256Hex } from "../crypto.js";
import type { AppEnv } from "../env.js";
import {
  jsonResponse,
  type AppContext,
  type AppVariables,
} from "../http-utils.js";
import { buildAuthorizationUrl } from "../providers/auth/registry.js";
import { registerSessionRoutes } from "./session-routes.js";

/**
 * Registers OAuth authentication, session (/api/me), and View As User routes.
 */
export function registerAuthRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: AppVariables }>,
): void {
  app.get("/auth/providers", (c: AppContext) => {
    const requestId = c.get("requestId");
    const configs = readOAuthConfigsFromEnv(c.env);
    const enabled = AUTH_REGISTRY.listEnabled(configs.map((cfg) => cfg.id));
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: enabled,
        message: "Enabled authentication providers.",
      }),
    );
  });

  app.get("/auth/:provider/login", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const providerId = c.req.param("provider") ?? "";
    const config = readOAuthConfigsFromEnv(c.env).find((cfg) => cfg.id === providerId);
    const provider = AUTH_REGISTRY.get(providerId);

    if (config === undefined || provider === undefined) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 404,
          responseCode: "PROVIDER_NOT_FOUND",
          message: "Authentication provider is not enabled.",
          retryable: false,
        }),
      );
    }

    if (c.env.DB === undefined) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 503,
          responseCode: "DATABASE_UNAVAILABLE",
          message: "Database binding is unavailable.",
          retryable: true,
        }),
      );
    }

    const appOrigin = (c.env.APP_ORIGIN ?? new URL(c.req.url).origin).replace(/\/$/, "");
    const rawState = generateOpaqueToken();
    const stateHash = await sha256Hex(rawState);
    const { verifier, challenge } = await generatePkcePair();
    const now = Date.now();
    const expiresAt = now + OAUTH_STATE_TTL_SECONDS * 1000;

    await c.env.DB.prepare(
      `INSERT INTO oauth_states (state_hash, provider, intent, pkce_verifier, expires_at, created_at)
       VALUES (?, ?, 'login', ?, ?, ?)`,
    )
      .bind(stateHash, provider.id, verifier, expiresAt, now)
      .run();

    const authUrl = buildAuthorizationUrl(config, {
      appOrigin,
      state: rawState,
      codeChallenge: challenge,
    });

    const headers = new Headers({ Location: authUrl });
    headers.append(
      "Set-Cookie",
      buildSetCookie(OAUTH_STATE_COOKIE, rawState, OAUTH_STATE_TTL_SECONDS, true),
    );
    return new Response(null, { status: 302, headers });
  });

  app.get("/auth/:provider/callback", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const providerId = c.req.param("provider") ?? "";
    const config = readOAuthConfigsFromEnv(c.env).find((cfg) => cfg.id === providerId);
    const provider = AUTH_REGISTRY.get(providerId);

    if (config === undefined || provider === undefined || c.env.DB === undefined) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 404,
          responseCode: "PROVIDER_NOT_FOUND",
          message: "Authentication provider is not enabled.",
          retryable: false,
        }),
      );
    }

    const code = c.req.query("code") ?? "";
    const stateParam = c.req.query("state") ?? "";
    const cookies = parseCookieHeader(c.req.header("Cookie") ?? null);
    const stateCookie = cookies.get(OAUTH_STATE_COOKIE) ?? "";

    if (
      code.length === 0 ||
      stateParam.length === 0 ||
      stateCookie.length === 0 ||
      stateParam !== stateCookie
    ) {
      const headers = new Headers({ "Content-Type": "application/json; charset=utf-8" });
      headers.append("Set-Cookie", clearCookie(OAUTH_STATE_COOKIE, true));
      return new Response(
        JSON.stringify(
          errorEnvelope({
            requestId,
            statusCode: 403,
            responseCode: "INVALID_OAUTH_STATE",
            message: "OAuth state validation failed.",
            retryable: false,
          }),
        ),
        { status: 403, headers },
      );
    }

    const stateHash = await sha256Hex(stateParam);
    const now = Date.now();
    const consumed = await c.env.DB.prepare(
      `DELETE FROM oauth_states
       WHERE state_hash = ? AND provider = ? AND expires_at > ?
       RETURNING pkce_verifier`,
    )
      .bind(stateHash, provider.id, now)
      .first<{ pkce_verifier: string | null }>();

    if (consumed === null) {
      const headers = new Headers({ "Content-Type": "application/json; charset=utf-8" });
      headers.append("Set-Cookie", clearCookie(OAUTH_STATE_COOKIE, true));
      return new Response(
        JSON.stringify(
          errorEnvelope({
            requestId,
            statusCode: 403,
            responseCode: "EXPIRED_OAUTH_STATE",
            message: "OAuth state expired or already used.",
            retryable: false,
          }),
        ),
        { status: 403, headers },
      );
    }

    let identity;
    try {
      identity = await exchangeOAuthCode(provider, config, code, consumed.pkce_verifier);
    } catch {
      const headers = new Headers({ "Content-Type": "application/json; charset=utf-8" });
      headers.append("Set-Cookie", clearCookie(OAUTH_STATE_COOKIE, true));
      return new Response(
        JSON.stringify(
          errorEnvelope({
            requestId,
            statusCode: 502,
            responseCode: "OAUTH_EXCHANGE_FAILED",
            message: "Could not complete sign-in with provider.",
            retryable: true,
          }),
        ),
        { status: 502, headers },
      );
    }

    await seedInitialAdmins(c.env.DB, c.env.INITIAL_ADMIN_IDENTITIES);

    const existingIdentity = await c.env.DB.prepare(
      `SELECT user_id FROM user_identities WHERE provider = ? AND provider_user_id = ?`,
    )
      .bind(identity.provider, identity.providerUserId)
      .first<{ user_id: string }>();

    const userId = existingIdentity?.user_id ?? `usr_${crypto.randomUUID()}`;
    const rawSession = generateOpaqueToken();
    const rawCsrf = generateOpaqueToken();
    const [sessionHash, csrfHash] = await Promise.all([
      sha256Hex(rawSession),
      sha256Hex(rawCsrf),
    ]);
    const sessionExpiresAt = now + SESSION_TTL_SECONDS * 1000;

    if (existingIdentity === null) {
      await c.env.DB.batch([
        c.env.DB.prepare(
          `INSERT INTO users (id, display_name, avatar_url, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
        ).bind(userId, identity.displayName, identity.avatarUrl, now, now),
        c.env.DB.prepare(
          `INSERT INTO user_identities (provider, provider_user_id, user_id, created_at)
           VALUES (?, ?, ?, ?)`,
        ).bind(identity.provider, identity.providerUserId, userId, now),
        c.env.DB.prepare(
          `INSERT INTO sessions (token_hash, user_id, csrf_hash, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        ).bind(sessionHash, userId, csrfHash, sessionExpiresAt, now),
      ]);
    } else {
      await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE users SET display_name = ?, avatar_url = ?, updated_at = ? WHERE id = ?`,
        ).bind(identity.displayName, identity.avatarUrl, now, userId),
        c.env.DB.prepare(
          `INSERT INTO sessions (token_hash, user_id, csrf_hash, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        ).bind(sessionHash, userId, csrfHash, sessionExpiresAt, now),
      ]);
    }

    const headers = new Headers({ Location: "/" });
    headers.append("Set-Cookie", clearCookie(OAUTH_STATE_COOKIE, true));
    headers.append(
      "Set-Cookie",
      buildSetCookie(SESSION_COOKIE, rawSession, SESSION_TTL_SECONDS, true),
    );
    headers.append(
      "Set-Cookie",
      buildSetCookie(CSRF_COOKIE, rawCsrf, SESSION_TTL_SECONDS, false),
    );
    return new Response(null, { status: 302, headers });
  });

  app.post("/auth/logout", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const okCsrf = await verifyCsrfAndOrigin(c.req.raw, c.env);
    if (!okCsrf) {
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

    if (c.env.DB !== undefined) {
      const cookies = parseCookieHeader(c.req.header("Cookie") ?? null);
      const rawSession = cookies.get(SESSION_COOKIE);
      if (rawSession !== undefined && rawSession.length > 0) {
        const tokenHash = await sha256Hex(rawSession);
        await c.env.DB.prepare(`DELETE FROM sessions WHERE token_hash = ?`)
          .bind(tokenHash)
          .run();
      }
    }

    const headers = new Headers({ "Content-Type": "application/json; charset=utf-8" });
    headers.append("Set-Cookie", clearCookie(SESSION_COOKIE, true));
    headers.append("Set-Cookie", clearCookie(CSRF_COOKIE, false));
    return new Response(
      JSON.stringify(
        okEnvelope({
          requestId,
          data: { loggedOut: true },
          message: "Signed out.",
        }),
      ),
      { status: 200, headers },
    );
  });

  registerSessionRoutes(app);
}
