import type { Hono } from "hono";
import { errorEnvelope, okEnvelope } from "../../../shared/api-envelope.js";
import { asTrimmedString, parseRecord, parseString } from "../../../shared/runtime-guards.js";
import {
  buildAuditLogStatement,
  buildConditionalAuditLogStatement,
} from "../../audit.js";
import { decryptWithAad, encryptWithAad } from "../../crypto.js";
import { readBatchRows } from "../../d1-rows.js";
import type { AppEnv } from "../../env.js";
import {
  isReservedOutboundHeader,
  jsonResponse,
  readBoundedJsonRecord,
  requireAdmin,
  requireCsrf,
  type AppContext,
  type AppVariables,
} from "../../http-utils.js";
import { buildOtlpTracePayload, exportToDestinations } from "../../observability/otlp-exporter.js";
import { assertSafeHttpsUrl } from "../../security.js";
import { maskSecretHint } from "../../settings-store.js";

interface OtlpDestinationTestRow {
  readonly id: string;
  readonly endpoint_url: string;
  readonly auth_header_name: string;
}

interface EncryptedSecretRow {
  readonly ciphertext: string;
  readonly iv: string;
}

function parseOtlpDestinationTestRow(value: unknown): OtlpDestinationTestRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const endpointUrl = parseString(rec["endpoint_url"]);
  const authHeaderName = parseString(rec["auth_header_name"]);
  if (id === null || endpointUrl === null || authHeaderName === null) {
    return null;
  }
  return {
    id,
    endpoint_url: endpointUrl,
    auth_header_name: authHeaderName,
  };
}

function parseEncryptedSecretRow(value: unknown): EncryptedSecretRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const ciphertext = parseString(rec["ciphertext"]);
  const iv = parseString(rec["iv"]);
  if (ciphertext === null || iv === null) {
    return null;
  }
  return { ciphertext, iv };
}

/**
 * Registers Admin Console OTLP observability destination routes.
 */
export function registerAdminObservabilityRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: AppVariables }>,
): void {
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
         LEFT JOIN otlp_destination_owners o ON o.destination_id = d.id
         LEFT JOIN encrypted_secrets s ON s.key = ('otlp.' || d.id || '.authorization')
         WHERE o.owner_user_id IS NULL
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
    const parsed = await readBoundedJsonRecord(c, 16 * 1024);
    if (!parsed.ok) {
      return parsed.response;
    }
    const body = parsed.data;
    const name = asTrimmedString(body?.["name"]);
    const endpointUrl = asTrimmedString(body?.["endpointUrl"]);
    const authHeaderName = asTrimmedString(body?.["authHeaderName"]) || "Authorization";
    const authorization = asTrimmedString(body?.["authorization"]);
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
    const encryptionKey = c.env.CREDENTIAL_ENCRYPTION_KEY ?? "";
    if (authorization.length > 0 && encryptionKey.length === 0) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 503,
          responseCode: "ENCRYPTION_UNAVAILABLE",
          message: "CREDENTIAL_ENCRYPTION_KEY is not configured.",
          retryable: false,
        }),
      );
    }
    const id = `otlp_${crypto.randomUUID()}`;
    const now = Date.now();
    const insertDestinationStmt = auth.db
      .prepare(
        `INSERT INTO otlp_destinations (id, name, enabled, endpoint_url, auth_header_name, headers_json, resource_attrs_json, updated_by, updated_at, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, '{}', '{}', ?6, ?7, ?8)`,
      )
      .bind(id, name, enabled, endpointUrl, authHeaderName, auth.session.userId, now, now);

    const auditStmt = buildAuditLogStatement(auth.db, {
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

    let hasAuth = false;
    if (authorization.length > 0 && encryptionKey.length > 0) {
      const secretKey = `otlp.${id}.authorization`;
      const encrypted = await encryptWithAad(authorization, encryptionKey, secretKey);
      const insertSecretStmt = auth.db
        .prepare(
          `INSERT INTO encrypted_secrets (key, ciphertext, iv, key_version, last4, updated_by, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
        )
        .bind(
          secretKey,
          encrypted.ciphertext,
          encrypted.iv,
          c.env.CREDENTIAL_KEY_VERSION ?? "v1",
          maskSecretHint(authorization),
          auth.session.userId,
          now,
        );
      await auth.db.batch([insertDestinationStmt, insertSecretStmt, auditStmt]);
      hasAuth = true;
    } else {
      await auth.db.batch([insertDestinationStmt, auditStmt]);
    }
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        statusCode: 201,
        data: { id, name, enabled: enabled === 1, endpointUrl, authHeaderName, hasAuth },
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
    const secretKey = `otlp.${id}.authorization`;
    const [destRes, secretRes] = await auth.db.batch([
      auth.db
        .prepare(
          `SELECT d.id, d.endpoint_url, d.auth_header_name
           FROM otlp_destinations d
           LEFT JOIN otlp_destination_owners o ON o.destination_id = d.id
           WHERE d.id = ?1 AND o.owner_user_id IS NULL LIMIT 1`,
        )
        .bind(id),
      auth.db
        .prepare(`SELECT ciphertext, iv FROM encrypted_secrets WHERE key = ?1 LIMIT 1`)
        .bind(secretKey),
    ]);
    const dest = readBatchRows(destRes, parseOtlpDestinationTestRow)[0] ?? null;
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
    const row = readBatchRows(secretRes, parseEncryptedSecretRow)[0] ?? null;
    let authHeaderValue: string | undefined;
    if (row !== null) {
      const encryptionKey = c.env.CREDENTIAL_ENCRYPTION_KEY ?? "";
      if (encryptionKey.length === 0) {
        return jsonResponse(
          requestId,
          okEnvelope({
            requestId,
            data: {
              destinationId: id,
              ok: false,
              error: "CREDENTIAL_ENCRYPTION_KEY is not configured for this destination's stored secret.",
            },
            message: "Test span failed.",
          }),
        );
      }
      try {
        authHeaderValue = await decryptWithAad(row, encryptionKey, secretKey);
      } catch {
        return jsonResponse(
          requestId,
          okEnvelope({
            requestId,
            data: {
              destinationId: id,
              ok: false,
              error: "Stored OTLP authorization secret could not be decrypted. Re-save destination credentials.",
            },
            message: "Test span failed.",
          }),
        );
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
    const [deleteDestRes] = await auth.db.batch([
      auth.db
        .prepare(
          `DELETE FROM otlp_destinations
           WHERE id = ?1 AND NOT EXISTS (
             SELECT 1 FROM otlp_destination_owners o WHERE o.destination_id = otlp_destinations.id
           )`,
        )
        .bind(id),
      buildConditionalAuditLogStatement(auth.db, {
        scope: "admin",
        actorUserId: auth.session.userId,
        actorRole: "admin",
        actorDisplay: auth.session.displayName,
        action: "otlp.delete",
        resourceType: "otlp_destination",
        resourceId: id,
        summary: `Deleted OTLP destination ${id}.`,
        requestId,
      }),
      auth.db.prepare(`DELETE FROM encrypted_secrets WHERE key = ?1`).bind(`otlp.${id}.authorization`),
    ]);
    if ((deleteDestRes?.meta.changes ?? 0) === 0) {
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
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { id, deleted: true },
        message: "OTLP destination deleted.",
      }),
    );
  });
}
