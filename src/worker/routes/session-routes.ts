import type { Hono } from "hono";
import { errorEnvelope, okEnvelope } from "../../shared/api-envelope.js";
import { loadSession, verifyCsrfAndOrigin } from "../auth.js";
import type { AppEnv } from "../env.js";
import { jsonResponse, type AppContext, type AppVariables } from "../http-utils.js";

async function requireActualAdminWithCsrf(
  c: AppContext,
): Promise<
  | { readonly ok: true; readonly db: D1Database; readonly tokenHash: string }
  | { readonly ok: false; readonly response: Response }
> {
  const requestId = c.get("requestId");
  if (c.env.DB === undefined) {
    return {
      ok: false,
      response: jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 503,
          responseCode: "DATABASE_UNAVAILABLE",
          message: "Database binding unavailable.",
          retryable: true,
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
  if (session.actualRole !== "admin") {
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
  const okCsrf = await verifyCsrfAndOrigin(c.req.raw, c.env, session.csrfHash);
  if (!okCsrf) {
    return {
      ok: false,
      response: jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 403,
          responseCode: "CSRF_INVALID",
          message: "CSRF validation failed.",
          retryable: false,
        }),
      ),
    };
  }
  return { ok: true, db: c.env.DB, tokenHash: session.tokenHash };
}

/**
 * Registers session introspection (/api/me) and admin View-As routes.
 */
export function registerSessionRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: AppVariables }>,
): void {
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
      c.env.DB.prepare(
        `SELECT value_json FROM app_settings WHERE key = 'audit.user_log_enabled' LIMIT 1`,
      ),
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
    const guard = await requireActualAdminWithCsrf(c);
    if (!guard.ok) {
      return guard.response;
    }
    await guard.db
      .prepare(`UPDATE sessions SET preview_role = 'user' WHERE token_hash = ?`)
      .bind(guard.tokenHash)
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
    const guard = await requireActualAdminWithCsrf(c);
    if (!guard.ok) {
      return guard.response;
    }
    await guard.db
      .prepare(`UPDATE sessions SET preview_role = NULL WHERE token_hash = ?`)
      .bind(guard.tokenHash)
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
