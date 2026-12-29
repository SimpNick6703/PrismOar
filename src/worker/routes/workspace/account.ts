import type { Hono } from "hono";
import { errorEnvelope, okEnvelope } from "../../../shared/api-envelope.js";
import { utcDateKey } from "../../../shared/format-time.js";
import {
  parseFiniteNumber,
  parseRecord,
  parseString,
} from "../../../shared/runtime-guards.js";
import {
  buildAuditLogQueryStatement,
  buildAuditLogStatement,
  buildConditionalAuditLogStatement,
  parseAuditLogRow,
} from "../../audit.js";
import { readBatchRows } from "../../d1-rows.js";
import type { AppEnv } from "../../env.js";
import {
  jsonResponse,
  readBoundedJsonRecord,
  requireCsrf,
  requireSession,
  type AppContext,
  type AppVariables,
} from "../../http-utils.js";
import {
  parseCreditPolicyRows,
  type AppSettingRow,
} from "../../settings-store.js";

function parsePolicyRow(value: unknown): AppSettingRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const key = parseString(rec["key"]);
  const valueJson = parseString(rec["value_json"]);
  if (key === null || valueJson === null) return null;
  return { key, value_json: valueJson };
}

function parseCreditBalanceRow(
  value: unknown,
): { readonly spent_inr: number; readonly reserved_inr: number } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const spentInr = parseFiniteNumber(rec["spent_inr"]);
  const reservedInr = parseFiniteNumber(rec["reserved_inr"]);
  if (spentInr === null || reservedInr === null) return null;
  return { spent_inr: spentInr, reserved_inr: reservedInr };
}

function parseByokExpiryRow(value: unknown): { readonly expires_at: number } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const expiresAt = parseFiniteNumber(rec["expires_at"]);
  if (expiresAt === null) return null;
  return { expires_at: expiresAt };
}

function parsePreferencesRow(
  value: unknown,
): { readonly moderation_opt_out: number; readonly doc_intel_provider: string } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const moderationOptOut = parseFiniteNumber(rec["moderation_opt_out"]);
  const docIntelProvider = parseString(rec["doc_intel_provider"]);
  if (moderationOptOut === null || docIntelProvider === null) return null;
  return {
    moderation_opt_out: moderationOptOut,
    doc_intel_provider: docIntelProvider,
  };
}

function parseSettingValueRow(value: unknown): { readonly value_json: string } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const valueJson = parseString(rec["value_json"]);
  if (valueJson === null) return null;
  return { value_json: valueJson };
}

/**
 * Registers workspace user account routes (/api/me/credits, preferences, identities, audit-logs).
 */
export function registerWorkspaceAccountRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: AppVariables }>,
): void {
  app.get("/api/me/credits", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const now = Date.now();
    const [policyResult, balanceResult, byokResult] = await auth.db.batch([
      auth.db
        .prepare(
          `SELECT key, value_json
           FROM app_settings
           WHERE key IN (?1, ?2)
           LIMIT 2`,
        )
        .bind("credits.daily_limit_inr", "credits.expires_at"),
      auth.db
        .prepare(
          `SELECT spent_inr, reserved_inr
           FROM credit_balances
           WHERE user_id = ?1 AND usage_date = ?2
           LIMIT 1`,
        )
        .bind(auth.session.userId, utcDateKey(now)),
      auth.db
        .prepare(
          `SELECT expires_at
           FROM byok_credentials
           WHERE user_id = ?1 AND expires_at > ?2
           LIMIT 1`,
        )
        .bind(auth.session.userId, now),
    ]);
    const policy = parseCreditPolicyRows(readBatchRows(policyResult, parsePolicyRow), now);
    const bal = readBatchRows(balanceResult, parseCreditBalanceRow)[0] ?? null;
    const hasSavedByok = readBatchRows(byokResult, parseByokExpiryRow)[0] ?? null;

    const used = (bal?.spent_inr ?? 0) + (bal?.reserved_inr ?? 0);
    const percentUsed =
      policy.dailyLimitInr > 0 ? Math.min(100, Number(((used / policy.dailyLimitInr) * 100).toFixed(2))) : 100;

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: {
          percentUsed,
          dailyLimitInr: policy.dailyLimitInr,
          expiresAt: policy.expiresAtIso,
          byokSaved: hasSavedByok !== null,
          byokExpiresAt: hasSavedByok?.expires_at ?? null,
        },
        message: "Credit status loaded.",
      }),
    );
  });

  app.get("/api/me/preferences", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const row = await auth.db
      .prepare(`SELECT moderation_opt_out, doc_intel_provider FROM user_preferences WHERE user_id = ?1`)
      .bind(auth.session.userId)
      .first<{ moderation_opt_out: number; doc_intel_provider: string }>();

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: {
          moderationOptOut: row?.moderation_opt_out === 1,
          docIntelProvider: row?.doc_intel_provider ?? "sarvam",
        },
        message: "Preferences loaded.",
      }),
    );
  });

  app.patch("/api/me/preferences", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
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
    if (body === null) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_PREFERENCES",
          message: "Request body must be a JSON object with at least one preference field.",
          retryable: false,
        }),
      );
    }
    const hasModerationOptOut = Object.prototype.hasOwnProperty.call(body, "moderationOptOut");
    const hasDocIntelProvider = Object.prototype.hasOwnProperty.call(body, "docIntelProvider");
    if (!hasModerationOptOut && !hasDocIntelProvider) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_PREFERENCES",
          message: "At least one of moderationOptOut or docIntelProvider must be provided.",
          retryable: false,
        }),
      );
    }
    let modOptOutParam: number | null = null;
    if (hasModerationOptOut) {
      if (typeof body["moderationOptOut"] !== "boolean") {
        return jsonResponse<null>(
          requestId,
          errorEnvelope({
            requestId,
            statusCode: 400,
            responseCode: "INVALID_PREFERENCES",
            message: "moderationOptOut must be a boolean.",
            retryable: false,
          }),
        );
      }
      modOptOutParam = body["moderationOptOut"] ? 1 : 0;
    }
    let docIntelProviderParam: "sarvam" | "azure" | null = null;
    if (hasDocIntelProvider) {
      const rawProvider = body["docIntelProvider"];
      if (rawProvider !== "sarvam" && rawProvider !== "azure") {
        return jsonResponse<null>(
          requestId,
          errorEnvelope({
            requestId,
            statusCode: 400,
            responseCode: "INVALID_PREFERENCES",
            message: "docIntelProvider must be 'sarvam' or 'azure'.",
            retryable: false,
          }),
        );
      }
      docIntelProviderParam = rawProvider;
    }
    const now = Date.now();
    const upsertStmt = auth.db
      .prepare(
        `INSERT INTO user_preferences (user_id, moderation_opt_out, doc_intel_provider, updated_at)
         VALUES (?1, COALESCE(?2, 0), COALESCE(?3, 'sarvam'), ?4)
         ON CONFLICT(user_id) DO UPDATE SET
           moderation_opt_out = COALESCE(?2, user_preferences.moderation_opt_out),
           doc_intel_provider = COALESCE(?3, user_preferences.doc_intel_provider),
           updated_at = excluded.updated_at
         RETURNING moderation_opt_out, doc_intel_provider`,
      )
      .bind(auth.session.userId, modOptOutParam, docIntelProviderParam, now);

    const auditStmt =
      modOptOutParam !== null && docIntelProviderParam !== null
        ? buildAuditLogStatement(auth.db, {
            scope: "user",
            actorUserId: auth.session.userId,
            actorRole: auth.session.effectiveRole,
            actorDisplay: auth.session.displayName,
            action: "preferences.update",
            resourceType: "user_preferences",
            resourceId: auth.session.userId,
            summary: "Updated personal workspace preferences.",
            diff: {
              moderationOptOut: modOptOutParam === 1,
              docIntelProvider: docIntelProviderParam,
            },
            requestId,
            nowMs: now,
          })
        : auth.db
            .prepare(
              `INSERT INTO audit_logs (
                id, scope, actor_user_id, actor_role, actor_display,
                action, resource_type, resource_id, summary, diff_json, request_id, created_at
              )
              SELECT
                ?1, ?2, ?3, ?4, ?5,
                ?6, ?7, ?8, ?9,
                json_object(
                  'moderationOptOut', CASE WHEN moderation_opt_out = 1 THEN json('true') ELSE json('false') END,
                  'docIntelProvider', doc_intel_provider
                ),
                ?10, ?11
              FROM user_preferences
              WHERE user_id = ?8
              LIMIT 1`,
            )
            .bind(
              `aud_${crypto.randomUUID()}`,
              "user",
              auth.session.userId,
              auth.session.effectiveRole,
              auth.session.displayName,
              "preferences.update",
              "user_preferences",
              auth.session.userId,
              "Updated personal workspace preferences.",
              requestId,
              now,
            );

    const [upsertResult] = await auth.db.batch([upsertStmt, auditStmt]);
    const persisted = readBatchRows(upsertResult, parsePreferencesRow)[0] ?? null;

    const moderationOptOut = (persisted?.moderation_opt_out ?? (modOptOutParam ?? 0)) === 1;
    const docIntelProvider = persisted?.doc_intel_provider ?? (docIntelProviderParam ?? "sarvam");

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { moderationOptOut, docIntelProvider },
        message: "Preferences saved.",
      }),
    );
  });

  app.get("/api/me/identities", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const rows = await auth.db
      .prepare(`SELECT provider, provider_user_id, created_at FROM user_identities WHERE user_id = ?1 LIMIT 20`)
      .bind(auth.session.userId)
      .all<{ provider: string; provider_user_id: string; created_at: number }>();

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: (rows.results ?? []).map((r) => ({
          provider: r.provider,
          providerUserId: r.provider_user_id,
          createdAt: r.created_at,
        })),
        message: "Connected identities loaded.",
      }),
    );
  });

  app.delete("/api/me/identities/:provider", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    const provider = c.req.param("provider") ?? "";
    const [deleteResult] = await auth.db.batch([
      auth.db
        .prepare(
          `DELETE FROM user_identities
           WHERE user_id = ?1 AND provider = ?2
             AND (SELECT COUNT(*) FROM user_identities WHERE user_id = ?1) > 1`,
        )
        .bind(auth.session.userId, provider),
      buildConditionalAuditLogStatement(auth.db, {
        scope: "user",
        actorUserId: auth.session.userId,
        actorRole: auth.session.effectiveRole,
        actorDisplay: auth.session.displayName,
        action: "identity.unlink",
        resourceType: "user_identity",
        resourceId: provider,
        summary: `Unlinked ${provider} identity.`,
        requestId,
      }),
    ]);
    if ((deleteResult?.meta?.changes ?? 0) === 0) {
      const targetRow = await auth.db
        .prepare(
          `SELECT 1 AS found FROM user_identities WHERE user_id = ?1 AND provider = ?2 LIMIT 1`,
        )
        .bind(auth.session.userId, provider)
        .first<{ found: number }>();
      if (targetRow === null) {
        return jsonResponse<null>(
          requestId,
          errorEnvelope({
            requestId,
            statusCode: 404,
            responseCode: "IDENTITY_NOT_FOUND",
            message: "Linked identity was not found.",
            retryable: false,
          }),
        );
      }
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "CANNOT_UNLINK_LAST_IDENTITY",
          message: "At least one linked identity must remain.",
          retryable: false,
        }),
      );
    }

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { provider, unlinked: true },
        message: "Identity unlinked.",
      }),
    );
  });

  app.get("/api/me/audit-logs", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const [settingBatch, logsBatch] = await auth.db.batch([
      auth.db.prepare(
        `SELECT value_json FROM app_settings WHERE key = 'audit.user_log_enabled' LIMIT 1`,
      ),
      buildAuditLogQueryStatement(auth.db, {
        scope: "user",
        actorUserId: auth.session.userId,
        limit: 50,
      }),
    ]);
    const settingRow = readBatchRows(settingBatch, parseSettingValueRow)[0] ?? null;
    let enabled: unknown;
    if (settingRow !== null) {
      try {
        enabled = JSON.parse(settingRow.value_json) as unknown;
      } catch {
        enabled = undefined;
      }
    }
    if (enabled === false) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 403,
          responseCode: "FEATURE_DISABLED",
          message: "User audit log is disabled by administrator.",
          retryable: false,
        }),
      );
    }
    const entries = readBatchRows(logsBatch, parseAuditLogRow);
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: entries,
        message: "Activity log loaded.",
      }),
    );
  });
}
