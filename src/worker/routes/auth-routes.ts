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
  createSessionForIdentity,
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
  applySecurityHeaders,
  jsonResponse,
  requireAdmin,
  requireCsrf,
  requireSession,
  type AppContext,
  type AppVariables,
} from "../http-utils.js";
import { buildAuthorizationUrl } from "../providers/auth/registry.js";

function oauthErrorResponse(
  requestId: string,
  statusCode: 403 | 502,
  responseCode: string,
  message: string,
  retryable: boolean,
): Response {
  const headers = new Headers({ "Content-Type": "application/json; charset=utf-8" });
  headers.append("Set-Cookie", clearCookie(OAUTH_STATE_COOKIE, true));
  applySecurityHeaders(headers, requestId);
  return new Response(
    JSON.stringify(
      errorEnvelope({
        requestId,
        statusCode,
        responseCode,
        message,
        retryable,
      }),
    ),
    { status: statusCode, headers },
  );
}

/**
 * Registers OAuth login/callback/logout, /api/me, and View As User routes.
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
    applySecurityHeaders(headers, requestId);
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
      return oauthErrorResponse(
        requestId,
        403,
        "INVALID_OAUTH_STATE",
        "OAuth state validation failed.",
        false,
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
      return oauthErrorResponse(
        requestId,
        403,
        "EXPIRED_OAUTH_STATE",
        "OAuth state expired or already used.",
        false,
      );
    }

    await seedInitialAdmins(c.env.DB, c.env.INITIAL_ADMIN_IDENTITIES);

    let identity;
    try {
      identity = await exchangeOAuthCode(provider, config, code, consumed.pkce_verifier);
    } catch {
      return oauthErrorResponse(
        requestId,
        502,
        "OAUTH_EXCHANGE_FAILED",
        "Could not complete sign-in with provider.",
        true,
      );
    }

    const { rawSession, rawCsrf } = await createSessionForIdentity(c.env.DB, identity, now);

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
    applySecurityHeaders(headers, requestId);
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
    applySecurityHeaders(headers, requestId);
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

  app.get("/api/me", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }

    const identitiesRes = await auth.db
      .prepare(`SELECT provider, provider_user_id FROM user_identities WHERE user_id = ?`)
      .bind(auth.session.userId)
      .all<{ provider: string; provider_user_id: string }>();

    const auditSetting = await auth.db
      .prepare(`SELECT value_json FROM app_settings WHERE key = 'audit.user_log_enabled'`)
      .first<{ value_json: string }>();

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: {
          user: {
            id: auth.session.userId,
            displayName: auth.session.displayName,
            avatarUrl: auth.session.avatarUrl,
          },
          actualRole: auth.session.actualRole,
          effectiveRole: auth.session.effectiveRole,
          previewRole: auth.session.previewRole,
          identities: (identitiesRes.results ?? []).map((i) => ({
            provider: i.provider,
            providerUserId: i.provider_user_id,
          })),
          features: {
            userAuditLogEnabled: auditSetting?.value_json !== "false",
          },
        },
        message: "Active session loaded.",
      }),
    );
  });

  app.post("/api/admin/view-as", async (c: AppContext) => {
    const requestId = c.get("requestId");
    if (c.env.DB === undefined) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 503,
          responseCode: "DATABASE_UNAVAILABLE",
          message: "Database binding unavailable.",
          retryable: true,
        }),
      );
    }
    const auth = await requireAdmin(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    await auth.db
      .prepare(`UPDATE sessions SET preview_role = 'user' WHERE token_hash = ?`)
      .bind(auth.session.tokenHash)
      .run();
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { previewRole: "user", effectiveRole: "user" },
        message: "Switched to View As User.",
      }),
    );
  });

  app.post("/api/admin/view-as/exit", async (c: AppContext) => {
    const requestId = c.get("requestId");
    if (c.env.DB === undefined) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 503,
          responseCode: "DATABASE_UNAVAILABLE",
          message: "Database binding unavailable.",
          retryable: true,
        }),
      );
    }
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    if (auth.session.actualRole !== "admin") {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 403,
          responseCode: "FORBIDDEN",
          message: "Admin role required.",
          retryable: false,
        }),
      );
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    await auth.db
      .prepare(`UPDATE sessions SET preview_role = NULL WHERE token_hash = ?`)
      .bind(auth.session.tokenHash)
      .run();
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { previewRole: null, effectiveRole: "admin" },
        message: "Exited View As User.",
      }),
    );
  });
}
