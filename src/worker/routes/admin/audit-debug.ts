import type { Hono } from "hono";
import { errorEnvelope, okEnvelope } from "../../../shared/api-envelope.js";
import { queryAuditLogs } from "../../audit.js";
import type { AppEnv } from "../../env.js";
import {
  jsonResponse,
  requireAdmin,
  type AppContext,
  type AppVariables,
} from "../../http-utils.js";
import { redactObject } from "../../security.js";

/**
 * Registers Admin Console audit log and requestId debug lookup routes.
 */
export function registerAdminAuditDebugRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: AppVariables }>,
): void {
  app.get("/api/admin/audit-logs", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireAdmin(c);
    if (!auth.ok) {
      return auth.response;
    }
    const entries = await queryAuditLogs(auth.db, { scope: "admin", limit: 100 });
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: entries,
        message: "Admin audit log loaded.",
      }),
    );
  });

  app.get("/api/admin/debug/:requestId", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireAdmin(c);
    if (!auth.ok) {
      return auth.response;
    }
    const lookupId = (c.req.param("requestId") ?? "").trim();
    const isPrefixLookup = /^[a-f0-9-]{8,35}$/i.test(lookupId);
    const row = isPrefixLookup
      ? await auth.db
          .prepare(
            `SELECT request_id, trace_id, route, method, user_id, actual_role, effective_role,
                    status_code, response_code, latency_ms, debug_json, created_at
             FROM request_logs
             WHERE request_id = ?1 OR request_id LIKE ?2
             ORDER BY created_at DESC
             LIMIT 1`,
          )
          .bind(lookupId, `${lookupId}%`)
          .first<Record<string, unknown>>()
      : await auth.db
          .prepare(
            `SELECT request_id, trace_id, route, method, user_id, actual_role, effective_role,
                    status_code, response_code, latency_ms, debug_json, created_at
             FROM request_logs WHERE request_id = ?1`,
          )
          .bind(lookupId)
          .first<Record<string, unknown>>();
    if (row === null) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 404,
          responseCode: "REQUEST_LOG_NOT_FOUND",
          message: "No debug record found for that requestId.",
          retryable: false,
        }),
      );
    }
    const sanitizedRow: Record<string, unknown> = { ...row };
    const rawDebugJson = sanitizedRow["debug_json"];
    if (typeof rawDebugJson === "string" && rawDebugJson.trim().length > 0) {
      try {
        sanitizedRow["debug_json"] = JSON.parse(rawDebugJson) as unknown;
      } catch {
        sanitizedRow["debug_json"] = "[REDACTED]";
      }
    }
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: redactObject(sanitizedRow),
        message: "Request log loaded.",
      }),
    );
  });
}
