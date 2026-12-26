import type { Hono } from "hono";
import { errorEnvelope, okEnvelope } from "../../../shared/api-envelope.js";
import { asRecord, asString } from "../../../shared/type-guards.js";
import { writeAuditLog } from "../../audit.js";
import type { AppEnv } from "../../env.js";
import {
  jsonResponse,
  requireAdmin,
  requireCsrf,
  type AppContext,
  type AppVariables,
} from "../../http-utils.js";

/**
 * Registers admin allowlist management routes.
 */
export function registerAdminAllowlistRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: AppVariables }>,
): void {
  app.get("/api/admin/admins", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireAdmin(c);
    if (!auth.ok) {
      return auth.response;
    }
    const rows = await auth.db
      .prepare(`SELECT provider, provider_user_id, note, added_by, created_at FROM admin_allowlist ORDER BY created_at ASC`)
      .all();
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: rows.results ?? [],
        message: "Admin allowlist loaded.",
      }),
    );
  });

  app.post("/api/admin/admins", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireAdmin(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    let body: Record<string, unknown> | null = null;
    try {
      body = asRecord(await c.req.json());
    } catch {
      body = null;
    }
    const provider = asString(body?.["provider"]);
    const providerUserId = asString(body?.["providerUserId"]);
    const note = asString(body?.["note"]) || null;
    if (provider.length === 0 || providerUserId.length === 0) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_ADMIN_ENTRY",
          message: "provider and providerUserId are required.",
          retryable: false,
        }),
      );
    }
    const now = Date.now();
    await auth.db
      .prepare(
        `INSERT INTO admin_allowlist (provider, provider_user_id, note, added_by, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(provider, provider_user_id) DO UPDATE SET note = excluded.note`,
      )
      .bind(provider, providerUserId, note, auth.session.userId, now)
      .run();
    await writeAuditLog(auth.db, {
      scope: "admin",
      actorUserId: auth.session.userId,
      actorRole: "admin",
      actorDisplay: auth.session.displayName,
      action: "admin.add",
      resourceType: "admin_allowlist",
      resourceId: `${provider}:${providerUserId}`,
      summary: `Added admin ${provider}:${providerUserId}.`,
      requestId,
      nowMs: now,
    });
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        statusCode: 201,
        data: { provider, providerUserId, added: true },
        message: "Admin added.",
      }),
    );
  });

  app.delete("/api/admin/admins/:provider/:providerUserId", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireAdmin(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    const provider = c.req.param("provider") ?? "";
    const providerUserId = c.req.param("providerUserId") ?? "";
    const countRow = await auth.db
      .prepare(`SELECT COUNT(*) AS cnt FROM admin_allowlist`)
      .first<{ cnt: number }>();
    if ((countRow?.cnt ?? 0) <= 1) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "CANNOT_REMOVE_LAST_ADMIN",
          message: "At least one admin must remain in the allowlist.",
          retryable: false,
        }),
      );
    }
    await auth.db
      .prepare(`DELETE FROM admin_allowlist WHERE provider = ?1 AND provider_user_id = ?2`)
      .bind(provider, providerUserId)
      .run();
    await writeAuditLog(auth.db, {
      scope: "admin",
      actorUserId: auth.session.userId,
      actorRole: "admin",
      actorDisplay: auth.session.displayName,
      action: "admin.remove",
      resourceType: "admin_allowlist",
      resourceId: `${provider}:${providerUserId}`,
      summary: `Removed admin ${provider}:${providerUserId}.`,
      requestId,
    });
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { provider, providerUserId, removed: true },
        message: "Admin removed.",
      }),
    );
  });
}
