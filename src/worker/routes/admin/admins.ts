import type { Hono } from "hono";
import { errorEnvelope, okEnvelope } from "../../../shared/api-envelope.js";
import { asTrimmedString } from "../../../shared/runtime-guards.js";
import {
  buildAuditLogStatement,
  buildConditionalAuditLogStatement,
} from "../../audit.js";
import type { AppEnv } from "../../env.js";
import {
  jsonResponse,
  readBoundedJsonRecord,
  requireAdmin,
  requireCsrf,
  type AppContext,
  type AppVariables,
} from "../../http-utils.js";

interface AdminAllowlistDbRow {
  readonly provider: string;
  readonly provider_user_id: string;
  readonly note: string | null;
  readonly added_by: string | null;
  readonly created_at: number;
}

/**
 * Registers Admin Console admin allowlist management routes.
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
      .prepare(`SELECT provider, provider_user_id, note, added_by, created_at FROM admin_allowlist ORDER BY created_at ASC LIMIT 200`)
      .all<AdminAllowlistDbRow>();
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
    const parsed = await readBoundedJsonRecord(c, 8 * 1024);
    if (!parsed.ok) {
      return parsed.response;
    }
    const body = parsed.data;
    const provider = asTrimmedString(body?.["provider"]);
    const providerUserId = asTrimmedString(body?.["providerUserId"]);
    const note = asTrimmedString(body?.["note"]) || null;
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
    await auth.db.batch([
      auth.db
        .prepare(
          `INSERT INTO admin_allowlist (provider, provider_user_id, note, added_by, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT(provider, provider_user_id) DO UPDATE SET note = excluded.note`,
        )
        .bind(provider, providerUserId, note, auth.session.userId, now),
      buildAuditLogStatement(auth.db, {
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
      }),
    ]);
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
    const [deleteResult] = await auth.db.batch([
      auth.db
        .prepare(
          `DELETE FROM admin_allowlist
           WHERE provider = ?1 AND provider_user_id = ?2
             AND (SELECT COUNT(*) FROM admin_allowlist) > 1`,
        )
        .bind(provider, providerUserId),
      buildConditionalAuditLogStatement(auth.db, {
        scope: "admin",
        actorUserId: auth.session.userId,
        actorRole: "admin",
        actorDisplay: auth.session.displayName,
        action: "admin.remove",
        resourceType: "admin_allowlist",
        resourceId: `${provider}:${providerUserId}`,
        summary: `Removed admin ${provider}:${providerUserId}.`,
        requestId,
      }),
    ]);
    if ((deleteResult?.meta?.changes ?? 0) === 0) {
      const targetRow = await auth.db
        .prepare(
          `SELECT 1 AS found FROM admin_allowlist WHERE provider = ?1 AND provider_user_id = ?2 LIMIT 1`,
        )
        .bind(provider, providerUserId)
        .first<{ found: number }>();
      if (targetRow === null) {
        return jsonResponse<null>(
          requestId,
          errorEnvelope({
            requestId,
            statusCode: 404,
            responseCode: "ADMIN_NOT_FOUND",
            message: "Admin entry was not found in the allowlist.",
            retryable: false,
          }),
        );
      }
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
