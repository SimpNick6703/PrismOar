import type { Hono } from "hono";
import { errorEnvelope, okEnvelope } from "../../shared/api-envelope.js";
import { queryAuditLogs, writeAuditLog } from "../audit.js";
import { decryptWithAad, encryptWithAad, sha256Hex } from "../crypto.js";
import type { AppEnv } from "../env.js";
import {
  isReservedOutboundHeader,
  jsonResponse,
  readBoundedJson,
  requireAdmin,
  requireCsrf,
  type AppContext,
  type AppVariables,
} from "../http-utils.js";
import { buildOtlpTracePayload, exportToDestinations } from "../observability/otlp-exporter.js";
import { assertSafeHttpsUrl, isSensitiveKey, redactObject } from "../security.js";
import { isProtectedSecretKey, maskSecretHint, setAppSetting } from "../settings-store.js";

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

interface PromptVersionDbRow {
  readonly id: string;
  readonly version_number: number;
  readonly content_md: string;
  readonly content_sha256: string;
  readonly change_summary: string | null;
  readonly status: string;
  readonly created_by: string | null;
  readonly created_at: number;
}

interface AppSettingDbRow {
  readonly key: string;
  readonly value_json: string;
  readonly description: string | null;
  readonly updated_by: string | null;
  readonly updated_at: number;
}

interface AdminAllowlistDbRow {
  readonly provider: string;
  readonly provider_user_id: string;
  readonly note: string | null;
  readonly added_by: string | null;
  readonly created_at: number;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Registers Admin Console API routes. Every route checks effectiveRole === "admin"
 * so "View As User" sessions genuinely receive 403 FORBIDDEN.
 */
export function registerAdminRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: AppVariables }>,
): void {
  app.get("/api/admin/prompts", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireAdmin(c);
    if (!auth.ok) {
      return auth.response;
    }
    const rows = await auth.db
      .prepare(
        `SELECT slug, title, description, active_version_id, allowed_vars_json, updated_by, updated_at
         FROM prompts ORDER BY slug ASC LIMIT 100`,
      )
      .all<{
        slug: string;
        title: string;
        description: string | null;
        active_version_id: string | null;
        allowed_vars_json: string;
        updated_by: string | null;
        updated_at: number;
      }>();
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: rows.results ?? [],
        message: "Prompts loaded.",
      }),
    );
  });

  app.get("/api/admin/prompts/:slug", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireAdmin(c);
    if (!auth.ok) {
      return auth.response;
    }
    const slug = c.req.param("slug") ?? "";
    const prompt = await auth.db
      .prepare(`SELECT slug, title, description, active_version_id, allowed_vars_json FROM prompts WHERE slug = ?1`)
      .bind(slug)
      .first<{
        slug: string;
        title: string;
        description: string | null;
        active_version_id: string | null;
        allowed_vars_json: string;
      }>();
    if (prompt === null) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 404,
          responseCode: "PROMPT_NOT_FOUND",
          message: "Prompt not found.",
          retryable: false,
        }),
      );
    }
    const versions = await auth.db
      .prepare(
        `SELECT id, version_number, content_md, content_sha256, change_summary, status, created_by, created_at
         FROM prompt_versions WHERE prompt_slug = ?1 ORDER BY version_number DESC LIMIT 25`,
      )
      .bind(slug)
      .all<PromptVersionDbRow>();
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { prompt, versions: versions.results ?? [] },
        message: "Prompt versions loaded.",
      }),
    );
  });

  app.post("/api/admin/prompts/:slug/versions", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireAdmin(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    const slug = c.req.param("slug") ?? "";
    const parsed = await readBoundedJson(c, 128 * 1024);
    if (!parsed.ok) {
      return parsed.response;
    }
    const body = asRecord(parsed.data);
    const contentMd = typeof body?.["contentMd"] === "string" ? body["contentMd"] : "";
    const changeSummary = asString(body?.["changeSummary"]) || "Updated prompt version";
    const publish = body?.["publish"] !== false;
    if (contentMd.trim().length === 0 || contentMd.length > 64_000) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_PROMPT",
          message:
            contentMd.length > 64_000
              ? "contentMd must not exceed 64000 characters."
              : "contentMd is required.",
          retryable: false,
        }),
      );
    }
    const latest = await auth.db
      .prepare(`SELECT COALESCE(MAX(version_number), 0) AS max_v FROM prompt_versions WHERE prompt_slug = ?1`)
      .bind(slug)
      .first<{ max_v: number }>();
    const nextVersion = (latest?.max_v ?? 0) + 1;
    const versionId = `pv_${crypto.randomUUID()}`;
    const sha = await sha256Hex(contentMd);
    const now = Date.now();
    const stmts: D1PreparedStatement[] = [];
    if (publish) {
      stmts.push(
        auth.db
          .prepare(
            `UPDATE prompt_versions
             SET status = 'archived'
             WHERE prompt_slug = ?1 AND status = 'published'`,
          )
          .bind(slug),
      );
    }
    stmts.push(
      auth.db
        .prepare(
          `INSERT INTO prompt_versions (id, prompt_slug, version_number, content_md, content_sha256, change_summary, status, created_by, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
        )
        .bind(versionId, slug, nextVersion, contentMd, sha, changeSummary, publish ? "published" : "draft", auth.session.userId, now),
    );
    if (publish) {
      stmts.push(
        auth.db
          .prepare(`UPDATE prompts SET active_version_id = ?1, updated_by = ?2, updated_at = ?3 WHERE slug = ?4`)
          .bind(versionId, auth.session.userId, now, slug),
      );
    }
    await auth.db.batch(stmts);
    await writeAuditLog(auth.db, {
      scope: "admin",
      actorUserId: auth.session.userId,
      actorRole: "admin",
      actorDisplay: auth.session.displayName,
      action: publish ? "prompt.publish" : "prompt.draft",
      resourceType: "prompt",
      resourceId: slug,
      summary: `${publish ? "Published" : "Drafted"} v${nextVersion} of ${slug}.`,
      diff: { versionNumber: nextVersion, changeSummary },
      requestId,
      nowMs: now,
    });
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        statusCode: 201,
        data: { id: versionId, versionNumber: nextVersion, published: publish },
        message: "Prompt version saved.",
      }),
    );
  });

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
    const parsed = await readBoundedJson(c, 32 * 1024);
    if (!parsed.ok) {
      return parsed.response;
    }
    const body = asRecord(parsed.data);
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
    await setAppSetting(auth.db, key, persistedValue, auth.session.userId, now);
    const auditValue = isSensitiveKey(key) ? "[REDACTED]" : persistedValue;
    await writeAuditLog(auth.db, {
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
    });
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
    const parsed = await readBoundedJson(c, 16 * 1024);
    if (!parsed.ok) {
      return parsed.response;
    }
    const body = asRecord(parsed.data);
    const value = asString(body?.["value"]);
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
    await auth.db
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
      .bind(key, encrypted.ciphertext, encrypted.iv, c.env.CREDENTIAL_KEY_VERSION ?? "v1", last4, auth.session.userId, now)
      .run();
    await writeAuditLog(auth.db, {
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
    });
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
    await auth.db.prepare(`DELETE FROM encrypted_secrets WHERE key = ?1`).bind(key).run();
    await writeAuditLog(auth.db, {
      scope: "admin",
      actorUserId: auth.session.userId,
      actorRole: "admin",
      actorDisplay: auth.session.displayName,
      action: "secret.delete",
      resourceType: "encrypted_secret",
      resourceId: key,
      summary: `Deleted encrypted secret ${key}.`,
      requestId,
    });
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { key, deleted: true },
        message: "Secret deleted.",
      }),
    );
  });

  app.get("/api/admin/observability/destinations", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireAdmin(c);
    if (!auth.ok) {
      return auth.response;
    }
    const rows = await auth.db
      .prepare(
        `SELECT d.id, d.name, d.enabled, d.endpoint_url, d.auth_header_name,
                CASE WHEN s.key IS NOT NULL THEN 1 ELSE 0 END AS has_auth,
                d.updated_at, d.created_at
         FROM otlp_destinations d
         LEFT JOIN encrypted_secrets s ON s.key = ('otlp.' || d.id || '.authorization')
         ORDER BY d.created_at ASC
         LIMIT 100`,
      )
      .all<{
        id: string;
        name: string;
        enabled: number;
        endpoint_url: string;
        auth_header_name: string;
        has_auth: number;
        updated_at: number;
        created_at: number;
      }>();

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: (rows.results ?? []).map((r) => ({
          id: r.id,
          name: r.name,
          enabled: r.enabled === 1,
          endpointUrl: r.endpoint_url,
          authHeaderName: r.auth_header_name,
          hasAuth: r.has_auth === 1,
          updatedAt: r.updated_at,
          createdAt: r.created_at,
        })),
        message: "OTLP destinations loaded.",
      }),
    );
  });

  app.post("/api/admin/observability/destinations", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireAdmin(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    const parsed = await readBoundedJson(c, 16 * 1024);
    if (!parsed.ok) {
      return parsed.response;
    }
    const body = asRecord(parsed.data);
    const name = asString(body?.["name"]);
    const endpointUrl = asString(body?.["endpointUrl"]);
    const authHeaderName = asString(body?.["authHeaderName"]) || "Authorization";
    const authorization = asString(body?.["authorization"]);
    const enabled = body?.["enabled"] === false ? 0 : 1;
    if (name.length === 0 || endpointUrl.length === 0) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_DESTINATION",
          message: "name and endpointUrl are required.",
          retryable: false,
        }),
      );
    }
    if (isReservedOutboundHeader(authHeaderName)) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_DESTINATION",
          message: "authHeaderName cannot be a reserved header (User-Agent, Content-Type, Host).",
          retryable: false,
        }),
      );
    }
    try {
      assertSafeHttpsUrl(endpointUrl);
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
    const id = `otlp_${crypto.randomUUID()}`;
    const now = Date.now();
    await auth.db
      .prepare(
        `INSERT INTO otlp_destinations (id, name, enabled, endpoint_url, auth_header_name, headers_json, resource_attrs_json, updated_by, updated_at, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, '{}', '{}', ?6, ?7, ?8)`,
      )
      .bind(id, name, enabled, endpointUrl, authHeaderName, auth.session.userId, now, now)
      .run();

    if (authorization.length > 0 && c.env.CREDENTIAL_ENCRYPTION_KEY !== undefined) {
      const secretKey = `otlp.${id}.authorization`;
      const encrypted = await encryptWithAad(authorization, c.env.CREDENTIAL_ENCRYPTION_KEY, secretKey);
      await auth.db
        .prepare(
          `INSERT INTO encrypted_secrets (key, ciphertext, iv, key_version, last4, updated_by, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
        )
        .bind(secretKey, encrypted.ciphertext, encrypted.iv, c.env.CREDENTIAL_KEY_VERSION ?? "v1", maskSecretHint(authorization), auth.session.userId, now)
        .run();
    }
    await writeAuditLog(auth.db, {
      scope: "admin",
      actorUserId: auth.session.userId,
      actorRole: "admin",
      actorDisplay: auth.session.displayName,
      action: "otlp.create",
      resourceType: "otlp_destination",
      resourceId: id,
      summary: `Created OTLP destination ${name}.`,
      requestId,
      nowMs: now,
    });
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        statusCode: 201,
        data: { id, name, enabled: enabled === 1, endpointUrl, authHeaderName, hasAuth: authorization.length > 0 },
        message: "OTLP destination created.",
      }),
    );
  });

  app.post("/api/admin/observability/destinations/:id/test", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireAdmin(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    const id = c.req.param("id") ?? "";
    const dest = await auth.db
      .prepare(`SELECT id, endpoint_url, auth_header_name FROM otlp_destinations WHERE id = ?1`)
      .bind(id)
      .first<{ id: string; endpoint_url: string; auth_header_name: string }>();
    if (dest === null) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 404,
          responseCode: "DESTINATION_NOT_FOUND",
          message: "OTLP destination not found.",
          retryable: false,
        }),
      );
    }
    let authHeaderValue: string | undefined;
    if (c.env.CREDENTIAL_ENCRYPTION_KEY !== undefined) {
      const secretKey = `otlp.${id}.authorization`;
      const row = await auth.db
        .prepare(`SELECT ciphertext, iv FROM encrypted_secrets WHERE key = ?1`)
        .bind(secretKey)
        .first<{ ciphertext: string; iv: string }>();
      if (row !== null) {
        authHeaderValue = await decryptWithAad(row, c.env.CREDENTIAL_ENCRYPTION_KEY, secretKey);
      }
    }
    const nowNano = `${Date.now()}000000`;
    const payload = buildOtlpTracePayload({
      traceId: crypto.randomUUID().replace(/-/g, ""),
      spanId: crypto.randomUUID().replace(/-/g, "").slice(0, 16),
      name: "prismoar.otlp_test",
      requestId,
      startTimeUnixNano: nowNano,
      endTimeUnixNano: nowNano,
      attributes: { "prismoar.test": true },
    });
    const [result] = await exportToDestinations(
      [{ id: dest.id, endpointUrl: dest.endpoint_url, authHeaderName: dest.auth_header_name, authHeaderValue }],
      payload,
      1,
    );
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: result ?? { destinationId: id, ok: false, error: "No result" },
        message: result?.ok === true ? "Test span delivered." : "Test span failed.",
      }),
    );
  });

  app.delete("/api/admin/observability/destinations/:id", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireAdmin(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    const id = c.req.param("id") ?? "";
    await auth.db.batch([
      auth.db.prepare(`DELETE FROM otlp_destinations WHERE id = ?1`).bind(id),
      auth.db.prepare(`DELETE FROM encrypted_secrets WHERE key = ?1`).bind(`otlp.${id}.authorization`),
    ]);
    await writeAuditLog(auth.db, {
      scope: "admin",
      actorUserId: auth.session.userId,
      actorRole: "admin",
      actorDisplay: auth.session.displayName,
      action: "otlp.delete",
      resourceType: "otlp_destination",
      resourceId: id,
      summary: `Deleted OTLP destination ${id}.`,
      requestId,
    });
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { id, deleted: true },
        message: "OTLP destination deleted.",
      }),
    );
  });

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
    const lookupId = c.req.param("requestId") ?? "";
    const row = await auth.db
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
    const parsed = await readBoundedJson(c, 8 * 1024);
    if (!parsed.ok) {
      return parsed.response;
    }
    const body = asRecord(parsed.data);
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
    const deleteResult = await auth.db
      .prepare(
        `DELETE FROM admin_allowlist
         WHERE provider = ?1 AND provider_user_id = ?2
           AND (SELECT COUNT(*) FROM admin_allowlist) > 1`,
      )
      .bind(provider, providerUserId)
      .run();
    if ((deleteResult.meta?.changes ?? 0) === 0) {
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
