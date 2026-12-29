import type { Hono } from "hono";
import { errorEnvelope, okEnvelope } from "../../../shared/api-envelope.js";
import { asTrimmedString } from "../../../shared/runtime-guards.js";
import { buildAuditLogStatement } from "../../audit.js";
import { encryptWithAad } from "../../crypto.js";
import type { AppEnv } from "../../env.js";
import {
  jsonResponse,
  readBoundedJsonRecord,
  requireCsrf,
  requireSession,
  type AppContext,
  type AppVariables,
} from "../../http-utils.js";
import { maskSecretHint } from "../../settings-store.js";
import { FIFTEEN_DAYS_MS, VALID_PLAN_TIERS } from "./workspace-helpers.js";

/**
 * Registers workspace BYOK Sarvam credential management routes.
 */
export function registerWorkspaceSarvamSettingsRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: AppVariables }>,
): void {
  app.post("/api/settings/sarvam", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    if (c.env.CREDENTIAL_ENCRYPTION_KEY === undefined || c.env.CREDENTIAL_ENCRYPTION_KEY.length === 0) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 503,
          responseCode: "ENCRYPTION_UNAVAILABLE",
          message: "Encryption key is not configured.",
          retryable: false,
        }),
      );
    }
    const parsed = await readBoundedJsonRecord(c, 8 * 1024);
    if (!parsed.ok) {
      return parsed.response;
    }
    const body = parsed.data;
    const apiKey = asTrimmedString(body?.["apiKey"]);
    const rawTier = asTrimmedString(body?.["planTier"]);
    const planTier = VALID_PLAN_TIERS.has(rawTier) ? rawTier : "payg";
    const maxOutputTokens = Math.max(256, Math.min(32_768, Number(body?.["maxOutputTokens"] ?? 4096) || 4096));
    const preferredModel = asTrimmedString(body?.["preferredModel"]) || null;
    if (apiKey.length < 8) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_API_KEY",
          message: "API key is required.",
          retryable: false,
        }),
      );
    }
    const encrypted = await encryptWithAad(apiKey, c.env.CREDENTIAL_ENCRYPTION_KEY, auth.session.userId);
    const now = Date.now();
    await auth.db.batch([
      auth.db
        .prepare(
          `INSERT INTO byok_credentials (user_id, ciphertext, iv, key_version, plan_tier, max_output_tokens, preferred_model, expires_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
           ON CONFLICT(user_id) DO UPDATE SET
             ciphertext = excluded.ciphertext,
             iv = excluded.iv,
             key_version = excluded.key_version,
             plan_tier = excluded.plan_tier,
             max_output_tokens = excluded.max_output_tokens,
             preferred_model = excluded.preferred_model,
             expires_at = excluded.expires_at,
             updated_at = excluded.updated_at`,
        )
        .bind(
          auth.session.userId,
          encrypted.ciphertext,
          encrypted.iv,
          c.env.CREDENTIAL_KEY_VERSION ?? "v1",
          planTier,
          maxOutputTokens,
          preferredModel,
          now + FIFTEEN_DAYS_MS,
          now,
        ),
      buildAuditLogStatement(auth.db, {
        scope: "user",
        actorUserId: auth.session.userId,
        actorRole: auth.session.effectiveRole,
        actorDisplay: auth.session.displayName,
        action: "byok.save",
        resourceType: "byok_credential",
        resourceId: auth.session.userId,
        summary: "Saved encrypted BYOK credential (15d TTL).",
        requestId,
        nowMs: now,
      }),
    ]);

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { saved: true, last4: maskSecretHint(apiKey), expiresAt: now + FIFTEEN_DAYS_MS },
        message: "BYOK key encrypted and saved.",
      }),
    );
  });

  app.delete("/api/settings/sarvam", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    await auth.db.batch([
      auth.db
        .prepare(`DELETE FROM byok_credentials WHERE user_id = ?1`)
        .bind(auth.session.userId),
      buildAuditLogStatement(auth.db, {
        scope: "user",
        actorUserId: auth.session.userId,
        actorRole: auth.session.effectiveRole,
        actorDisplay: auth.session.displayName,
        action: "byok.delete",
        resourceType: "byok_credential",
        resourceId: auth.session.userId,
        summary: "Removed saved BYOK credential.",
        requestId,
      }),
    ]);
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { deleted: true },
        message: "Saved BYOK key removed.",
      }),
    );
  });
}
