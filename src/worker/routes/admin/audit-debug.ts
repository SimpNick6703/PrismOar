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

const DEBUG_SELECT_PREFIX_SQL = `SELECT request_id, trace_id, route, method, user_id, actual_role, effective_role,
                    status_code, response_code, latency_ms, debug_json, created_at
             FROM request_logs
             WHERE request_id >= ?1 AND request_id < ?2
             ORDER BY request_id ASC
             LIMIT 1`;

/**
 * Computes the exclusive upper bound for a non-empty ASCII prefix string
 * so SQLite can execute a primary-key range seek (`>= prefix AND < upperBound`).
 */
function nextAsciiPrefixBound(prefix: string): string {
  const lastCode = prefix.charCodeAt(prefix.length - 1);
  return `${prefix.slice(0, -1)}${String.fromCharCode(lastCode + 1)}`;
}

async function findRequestLogByPrefix(
  db: D1Database,
  lookupId: string,
): Promise<Record<string, unknown> | null> {
  const lowerPrefix = lookupId.toLowerCase();
  const lowerMatch = await db
    .prepare(DEBUG_SELECT_PREFIX_SQL)
    .bind(lowerPrefix, nextAsciiPrefixBound(lowerPrefix))
    .first<Record<string, unknown>>();
  if (lowerMatch !== null || lookupId === lowerPrefix) {
    return lowerMatch;
  }
  return db
    .prepare(DEBUG_SELECT_PREFIX_SQL)
    .bind(lookupId, nextAsciiPrefixBound(lookupId))
    .first<Record<string, unknown>>();
}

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
      ? await findRequestLogByPrefix(auth.db, lookupId)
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
