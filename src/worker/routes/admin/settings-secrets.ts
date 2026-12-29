import type { Hono } from "hono";
import { errorEnvelope, okEnvelope } from "../../../shared/api-envelope.js";
import { asTrimmedString } from "../../../shared/runtime-guards.js";
import {
  buildAuditLogStatement,
  buildConditionalAuditLogStatement,
} from "../../audit.js";
import { encryptWithAad } from "../../crypto.js";
import type { AppEnv } from "../../env.js";
import {
  jsonResponse,
  readBoundedJsonRecord,
  requireAdmin,
  requireCsrf,
  type AppContext,
  type AppVariables,
} from "../../http-utils.js";
import { assertSafeHttpsUrl, isSensitiveKey } from "../../security.js";
import {
  buildSetAppSettingStatement,
  isProtectedSecretKey,
  maskSecretHint,
} from "../../settings-store.js";

interface AppSettingDbRow {
  readonly key: string;
  readonly value_json: string;
  readonly description: string | null;
  readonly updated_by: string | null;
  readonly updated_at: number;
}

/**
 * Registers Admin Console settings and write-only encrypted secrets routes.
 */
export function registerAdminSettingsSecretRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: AppVariables }>,
): void {
  app.get("/api/admin/settings", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireAdmin(c);
    if (!auth.ok) {
      return auth.response;
    }
    const rows = await auth.db
      .prepare(`SELECT key, value_json, description, updated_by, updated_at FROM app_settings ORDER BY key ASC LIMIT 200`)
      .all<AppSettingDbRow>();
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: rows.results ?? [],
        message: "Settings loaded.",
      }),
    );
  });

  app.patch("/api/admin/settings/:key", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireAdmin(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    const key = c.req.param("key") ?? "";
    const parsed = await readBoundedJsonRecord(c, 32 * 1024);
    if (!parsed.ok) {
      return parsed.response;
    }
    const body = parsed.data;
    if (key.length === 0 || body === null || !("value" in body)) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_SETTING",
          message: "Setting key and value are required.",
          retryable: false,
        }),
      );
    }
    const rawValue = body["value"];
    let persistedValue: unknown = rawValue;
    if (key === "postgres_sync.http_endpoint") {
      if (rawValue !== null && typeof rawValue !== "string") {
        return jsonResponse<null>(
          requestId,
          errorEnvelope({
            requestId,
            statusCode: 400,
            responseCode: "INVALID_SETTING",
            message: "postgres_sync.http_endpoint must be a string or null.",
            retryable: false,
          }),
        );
      }
      if (typeof rawValue === "string") {
        const trimmed = rawValue.trim();
        if (trimmed.length > 0) {
          try {
            assertSafeHttpsUrl(trimmed);
          } catch {
            return jsonResponse<null>(
              requestId,
              errorEnvelope({
                requestId,
                statusCode: 400,
                responseCode: "UNSAFE_ENDPOINT_URL",
                message: "Endpoint must be a safe HTTPS URL on port 443.",
                retryable: false,
              }),
            );
          }
        }
        persistedValue = trimmed;
      }
    }
    const now = Date.now();
    const auditValue = isSensitiveKey(key) ? "[REDACTED]" : persistedValue;
    await auth.db.batch([
      buildSetAppSettingStatement(auth.db, key, persistedValue, auth.session.userId, now),
      buildAuditLogStatement(auth.db, {
        scope: "admin",
        actorUserId: auth.session.userId,
        actorRole: "admin",
        actorDisplay: auth.session.displayName,
        action: "setting.update",
        resourceType: "app_setting",
        resourceId: key,
        summary: `Updated setting ${key}.`,
        diff: { key, value: auditValue },
        requestId,
        nowMs: now,
      }),
    ]);
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { key, updated: true },
        message: "Setting updated.",
      }),
    );
  });

  app.get("/api/admin/secrets", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireAdmin(c);
    if (!auth.ok) {
      return auth.response;
    }
    const rows = await auth.db
      .prepare(`SELECT key, key_version, last4, updated_by, updated_at FROM encrypted_secrets ORDER BY key ASC LIMIT 200`)
      .all<{
        key: string;
        key_version: string;
        last4: string | null;
        updated_by: string | null;
        updated_at: number;
      }>();
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: (rows.results ?? []).map((r) => ({
          key: r.key,
          keyVersion: r.key_version,
          last4: r.last4,
          protected: isProtectedSecretKey(r.key),
          updatedBy: r.updated_by,
          updatedAt: r.updated_at,
        })),
        message: "Secret metadata loaded (write-only).",
      }),
    );
  });

  app.put("/api/admin/secrets/:key", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireAdmin(c);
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
          message: "Encryption key is unavailable.",
          retryable: false,
        }),
      );
    }
    const key = c.req.param("key") ?? "";
    const parsed = await readBoundedJsonRecord(c, 16 * 1024);
    if (!parsed.ok) {
      return parsed.response;
    }
    const body = parsed.data;
    const value = asTrimmedString(body?.["value"]);
    if (key.length === 0 || value.length === 0) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_SECRET",
          message: "Secret key and non-empty value are required.",
          retryable: false,
        }),
      );
    }
    const encrypted = await encryptWithAad(value, c.env.CREDENTIAL_ENCRYPTION_KEY, key);
    const last4 = maskSecretHint(value);
    const now = Date.now();
    await auth.db.batch([
      auth.db
        .prepare(
          `INSERT INTO encrypted_secrets (key, ciphertext, iv, key_version, last4, updated_by, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
           ON CONFLICT(key) DO UPDATE SET
             ciphertext = excluded.ciphertext,
             iv = excluded.iv,
             key_version = excluded.key_version,
             last4 = excluded.last4,
             updated_by = excluded.updated_by,
             updated_at = excluded.updated_at`,
        )
        .bind(key, encrypted.ciphertext, encrypted.iv, c.env.CREDENTIAL_KEY_VERSION ?? "v1", last4, auth.session.userId, now),
      buildAuditLogStatement(auth.db, {
        scope: "admin",
        actorUserId: auth.session.userId,
        actorRole: "admin",
        actorDisplay: auth.session.displayName,
        action: "secret.upsert",
        resourceType: "encrypted_secret",
        resourceId: key,
        summary: `Updated encrypted secret ${key}.`,
        requestId,
        nowMs: now,
      }),
    ]);
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { key, last4, saved: true },
        message: "Secret updated.",
      }),
    );
  });

  app.delete("/api/admin/secrets/:key", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireAdmin(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    const key = c.req.param("key") ?? "";
    if (isProtectedSecretKey(key)) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "PROTECTED_SECRET_KEY",
          message: "Protected lockout-critical secrets cannot be deleted from UI.",
          retryable: false,
        }),
      );
    }
    const [deleteRes] = await auth.db.batch([
      auth.db
        .prepare(`DELETE FROM encrypted_secrets WHERE key = ?1`)
        .bind(key),
      buildConditionalAuditLogStatement(auth.db, {
        scope: "admin",
        actorUserId: auth.session.userId,
        actorRole: "admin",
        actorDisplay: auth.session.displayName,
        action: "secret.delete",
        resourceType: "encrypted_secret",
        resourceId: key,
        summary: `Deleted encrypted secret ${key}.`,
        requestId,
      }),
    ]);
    if ((deleteRes?.meta.changes ?? 0) === 0) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 404,
          responseCode: "SECRET_NOT_FOUND",
          message: "Encrypted secret not found.",
          retryable: false,
        }),
      );
    }
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { key, deleted: true },
        message: "Secret deleted.",
      }),
    );
  });
}
