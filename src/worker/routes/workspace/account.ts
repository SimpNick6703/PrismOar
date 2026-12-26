import type { Hono } from "hono";
import { errorEnvelope, okEnvelope } from "../../../shared/api-envelope.js";
import { utcDateKey } from "../../../shared/format-time.js";
import { asRecord, asString } from "../../../shared/type-guards.js";
import { queryAuditLogs, writeAuditLog } from "../../audit.js";
import type { AppEnv } from "../../env.js";
import {
  jsonResponse,
  requireCsrf,
  requireSession,
  type AppContext,
  type AppVariables,
} from "../../http-utils.js";
import { getAppSetting, getCreditPolicy } from "../../settings-store.js";

/**
 * Registers authenticated user account routes: credits, preferences, identities, and audit logs.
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
    const policy = await getCreditPolicy(auth.db, now);
    const bal = await auth.db
      .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = ?1 AND usage_date = ?2`)
      .bind(auth.session.userId, utcDateKey(now))
      .first<{ spent_inr: number; reserved_inr: number }>();
    const hasSavedByok = await auth.db
      .prepare(`SELECT expires_at FROM byok_credentials WHERE user_id = ?1 AND expires_at > ?2`)
      .bind(auth.session.userId, now)
      .first<{ expires_at: number }>();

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
    let body: Record<string, unknown> | null = null;
    try {
      body = asRecord(await c.req.json());
    } catch {
      body = null;
    }
    const modOptOut = body?.["moderationOptOut"] === true ? 1 : 0;
    const providerRaw = asString(body?.["docIntelProvider"]);
    const docIntelProvider = providerRaw === "azure" ? "azure" : "sarvam";
    const now = Date.now();
    await auth.db
      .prepare(
        `INSERT INTO user_preferences (user_id, moderation_opt_out, doc_intel_provider, updated_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(user_id) DO UPDATE SET
           moderation_opt_out = excluded.moderation_opt_out,
           doc_intel_provider = excluded.doc_intel_provider,
           updated_at = excluded.updated_at`,
      )
      .bind(auth.session.userId, modOptOut, docIntelProvider, now)
      .run();

    await writeAuditLog(auth.db, {
      scope: "user",
      actorUserId: auth.session.userId,
      actorRole: auth.session.effectiveRole,
      actorDisplay: auth.session.displayName,
      action: "preferences.update",
      resourceType: "user_preferences",
      resourceId: auth.session.userId,
      summary: "Updated personal workspace preferences.",
      diff: { moderationOptOut: modOptOut === 1, docIntelProvider },
      requestId,
      nowMs: now,
    });

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { moderationOptOut: modOptOut === 1, docIntelProvider },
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
      .prepare(`SELECT provider, provider_user_id, created_at FROM user_identities WHERE user_id = ?1`)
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
    const countRow = await auth.db
      .prepare(`SELECT COUNT(*) AS cnt FROM user_identities WHERE user_id = ?1`)
      .bind(auth.session.userId)
      .first<{ cnt: number }>();
    if ((countRow?.cnt ?? 0) <= 1) {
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
    await auth.db
      .prepare(`DELETE FROM user_identities WHERE user_id = ?1 AND provider = ?2`)
      .bind(auth.session.userId, provider)
      .run();

    await writeAuditLog(auth.db, {
      scope: "user",
      actorUserId: auth.session.userId,
      actorRole: auth.session.effectiveRole,
      actorDisplay: auth.session.displayName,
      action: "identity.unlink",
      resourceType: "user_identity",
      resourceId: provider,
      summary: `Unlinked ${provider} identity.`,
      requestId,
    });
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
    const enabled = await getAppSetting(auth.db, "audit.user_log_enabled");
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
    const entries = await queryAuditLogs(auth.db, {
      scope: "user",
      actorUserId: auth.session.userId,
      limit: 50,
    });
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
