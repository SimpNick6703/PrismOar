import { Hono } from "hono";
import {
  errorEnvelope,
  okEnvelope,
  resolveRequestId,
} from "../shared/api-envelope.js";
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
  loadSession,
  parseCookieHeader,
  readOAuthConfigsFromEnv,
  seedInitialAdmins,
  verifyCsrfAndOrigin,
} from "./auth.js";
import { DisabledArchiveSink, PostgresHttpSink } from "./archive/archive-sink.js";
import { decryptWithAad, generateOpaqueToken, sha256Hex } from "./crypto.js";
import type { AppEnv } from "./env.js";
import {
  applySecurityHeaders,
  buildCspHeader,
  jsonResponse,
  type AppContext,
  type AppVariables,
} from "./http-utils.js";
import {
  expireExportedRepos,
  expireTransientRecords,
  flushAgedSyncedRows,
  syncWalBatch,
} from "./maintenance.js";
import { getAppSetting } from "./settings-store.js";
import { buildAuthorizationUrl } from "./providers/auth/registry.js";
import { registerAdminRoutes } from "./routes/admin.js";
import { registerWorkspaceRoutes } from "./routes/workspace.js";
import { isAllowedOrigin } from "./security.js";

export { buildCspHeader };

interface HealthPayload {
  readonly status: "ok";
}

function applyCorsHeaders(headers: Headers, origin: string | null, env: AppEnv): boolean {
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

function createApp(): Hono<{ Bindings: AppEnv; Variables: AppVariables }> {
  const app = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

  app.use("*", async (c: AppContext, next: () => Promise<void>) => {
    const requestId = resolveRequestId(c.req.header("X-Request-Id") ?? null);
    c.set("requestId", requestId);
    const origin = c.req.header("Origin") ?? null;

    if (c.req.method.toUpperCase() === "OPTIONS") {
      const headers = new Headers();
      const allowed = applyCorsHeaders(headers, origin, c.env);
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

    await next();
    applySecurityHeaders(c.res.headers, requestId);
    applyCorsHeaders(c.res.headers, origin, c.env);
  });

  app.all("/api/health", (c: AppContext) => {
    const requestId = c.get("requestId");
    const method = c.req.method.toUpperCase();

    if (method === "GET") {
      return jsonResponse<HealthPayload>(
        requestId,
        okEnvelope<HealthPayload>({
          requestId,
          data: { status: "ok" },
          message: "Service healthy.",
        }),
      );
    }

    if (method === "HEAD") {
      const headers = new Headers({
        "Content-Type": "application/json; charset=utf-8",
      });
      return new Response(null, { status: 200, headers });
    }

    return jsonResponse<null>(
      requestId,
      errorEnvelope({
        requestId,
        statusCode: 405,
        responseCode: "METHOD_NOT_ALLOWED",
        message: "Method not allowed.",
        retryable: false,
        details: { method },
      }),
      { Allow: "GET, HEAD" },
    );
  });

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

  app.get("/api/me", async (c: AppContext) => {
    const requestId = c.get("requestId");
    if (c.env.DB === undefined) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 401,
          responseCode: "UNAUTHENTICATED",
          message: "Sign in required.",
          retryable: false,
        }),
      );
    }

    const session = await loadSession(c.req.raw, c.env.DB);
    if (session === null) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 401,
          responseCode: "UNAUTHENTICATED",
          message: "Sign in required.",
          retryable: false,
        }),
      );
    }

    const [identitiesBatch, auditSettingBatch] = await c.env.DB.batch([
      c.env.DB
        .prepare(`SELECT provider, provider_user_id FROM user_identities WHERE user_id = ?1 LIMIT 20`)
        .bind(session.userId),
      c.env.DB.prepare(`SELECT value_json FROM app_settings WHERE key = 'audit.user_log_enabled' LIMIT 1`),
    ]);

    const identityRows = (identitiesBatch?.results ?? []) as ReadonlyArray<{
      provider: string;
      provider_user_id: string;
    }>;
    const auditRows = (auditSettingBatch?.results ?? []) as ReadonlyArray<{
      value_json: string;
    }>;
    const auditSetting = auditRows[0] ?? null;

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: {
          user: {
            id: session.userId,
            displayName: session.displayName,
            avatarUrl: session.avatarUrl,
          },
          actualRole: session.actualRole,
          effectiveRole: session.effectiveRole,
          previewRole: session.previewRole,
          identities: identityRows.map((i) => ({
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
    const session = await loadSession(c.req.raw, c.env.DB);
    if (session === null) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 401,
          responseCode: "UNAUTHENTICATED",
          message: "Sign in required.",
          retryable: false,
        }),
      );
    }
    if (session.actualRole !== "admin") {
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
    const okCsrf = await verifyCsrfAndOrigin(c.req.raw, c.env, session.csrfHash);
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
    await c.env.DB.prepare(`UPDATE sessions SET preview_role = 'user' WHERE token_hash = ?`)
      .bind(session.tokenHash)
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
    const session = await loadSession(c.req.raw, c.env.DB);
    if (session === null) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 401,
          responseCode: "UNAUTHENTICATED",
          message: "Sign in required.",
          retryable: false,
        }),
      );
    }
    if (session.actualRole !== "admin") {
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
    const okCsrf = await verifyCsrfAndOrigin(c.req.raw, c.env, session.csrfHash);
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
    await c.env.DB.prepare(`UPDATE sessions SET preview_role = NULL WHERE token_hash = ?`)
      .bind(session.tokenHash)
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

  registerWorkspaceRoutes(app);
  registerAdminRoutes(app);

  app.notFound((c: AppContext) => {
    const requestId = c.get("requestId") ?? resolveRequestId(null);
    return jsonResponse<null>(
      requestId,
      errorEnvelope({
        requestId,
        statusCode: 404,
        responseCode: "NOT_FOUND",
        message: "Route not found.",
        retryable: false,
      }),
    );
  });

  app.onError((_err: Error, c: AppContext) => {
    const requestId = c.get("requestId") ?? resolveRequestId(null);
    const res = jsonResponse<null>(
      requestId,
      errorEnvelope({
        requestId,
        statusCode: 500,
        responseCode: "INTERNAL_ERROR",
        message: "Internal server error.",
        retryable: true,
      }),
    );
    applySecurityHeaders(res.headers, requestId);
    return res;
  });

  return app;
}

const app = createApp();

/**
 * Worker entry point exposing HTTP handling and a placeholder Cron handler
 * wired in later tasks.
 *
 * Example:
 * ```ts
 * const res = await worker.fetch(new Request("https://example.com/api/health"));
 * ```
 */
async function resolvePostgresSyncAuthToken(
  db: D1Database,
  env: AppEnv,
): Promise<string | undefined> {
  if (env.CREDENTIAL_ENCRYPTION_KEY !== undefined && env.CREDENTIAL_ENCRYPTION_KEY.length > 0) {
    try {
      const row = await db
        .prepare(`SELECT ciphertext, iv FROM encrypted_secrets WHERE key = ?1`)
        .bind("postgres_sync.auth_token")
        .first<{ ciphertext: string; iv: string }>();
      if (row !== null) {
        const decrypted = (
          await decryptWithAad(row, env.CREDENTIAL_ENCRYPTION_KEY, "postgres_sync.auth_token")
        ).trim();
        if (decrypted.length > 0) {
          return decrypted;
        }
      }
    } catch {
      // Fall back cleanly to environment binding without exposing secret details.
    }
  }
  const envToken = env.POSTGRES_SYNC_AUTH_TOKEN?.trim() ?? "";
  return envToken.length > 0 ? envToken : undefined;
}

const worker = {
  async fetch(request: Request, env?: AppEnv): Promise<Response> {
    const method = request.method.toUpperCase();
    if (method === "TRACE" || method === "TRACK" || method === "CONNECT") {
      const requestId = resolveRequestId(request.headers.get("X-Request-Id"));
      const res = jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 405,
          responseCode: "METHOD_NOT_ALLOWED",
          message: "Method not allowed.",
          retryable: false,
          details: { method },
        }),
        { Allow: "GET, HEAD" },
      );
      applySecurityHeaders(res.headers, requestId);
      return res;
    }
    return app.fetch(request, env ?? {});
  },

  async scheduled(
    controller: ScheduledController,
    env: AppEnv,
    ctx: ExecutionContext,
  ): Promise<void> {
    if (env.DB === undefined) {
      return;
    }
    const db = env.DB;
    const nowMs = Date.now();
    const runTask = async (): Promise<void> => {
      if (controller.cron === "0 * * * *") {
        const mode = await getAppSetting(db, "postgres_sync.mode");
        const flushDaysRaw = await getAppSetting(db, "postgres_sync.flush_after_days");
        const flushDays = typeof flushDaysRaw === "number" ? flushDaysRaw : 30;
        const resolvedSyncMode = typeof mode === "string" ? mode : "disabled";
        await flushAgedSyncedRows(db, flushDays, nowMs, resolvedSyncMode);
        await expireExportedRepos(db, 20, nowMs);
        return;
      }

      const mode = await getAppSetting(db, "postgres_sync.mode");
      const endpointRaw = await getAppSetting(db, "postgres_sync.http_endpoint");
      const authToken =
        mode === "http" ? await resolvePostgresSyncAuthToken(db, env) : undefined;
      const sink =
        mode === "http"
          ? new PostgresHttpSink({
              endpointUrl: typeof endpointRaw === "string" ? endpointRaw.trim() : "",
              authToken,
            })
          : new DisabledArchiveSink();

      await expireTransientRecords(db, nowMs);
      if (mode === "http") {
        await syncWalBatch(db, sink, 50, nowMs);
      }
    };
    ctx.waitUntil(runTask());
  },
};

export default worker;
