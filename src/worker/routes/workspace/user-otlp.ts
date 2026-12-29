import type { Hono } from "hono";
import { errorEnvelope, okEnvelope } from "../../../shared/api-envelope.js";
import {
  DEFAULT_PLATFORM_OTLP_FIELDS,
  DEFAULT_USER_OTLP_FIELDS,
  DEFAULT_USER_OTLP_PREFERENCES,
  normalizeOtlpAuthHeader,
  parseOtlpExportFields,
  type OtlpExportFields,
  type UserOtlpPreferences,
} from "../../../shared/otlp-config.js";
import {
  asTrimmedString,
  parseBoolean,
  parseFiniteNumber,
  parseRecord,
  parseString,
} from "../../../shared/runtime-guards.js";
import { decryptWithAad, encryptWithAad } from "../../crypto.js";
import { maskSecretHint } from "../../settings-store.js";
import { readBatchRows } from "../../d1-rows.js";
import type { AppEnv } from "../../env.js";
import {
  isReservedOutboundHeader,
  jsonResponse,
  readBoundedJsonRecord,
  requireCsrf,
  requireSession,
  type AppContext,
  type AppVariables,
} from "../../http-utils.js";
import { buildOtlpTracePayload, exportToDestinations } from "../../observability/otlp-exporter.js";
import { assertSafeHttpsUrl } from "../../security.js";

const TEST_RATE_LIMIT_PER_MIN = 5;
const ONE_MINUTE_MS = 60_000;

interface UserOtlpRow {
  readonly id: string;
  readonly name: string;
  readonly enabled: number;
  readonly endpoint_url: string;
  readonly auth_header_name: string;
  readonly has_auth: number;
  readonly updated_at: number;
  readonly created_at: number;
}

interface UserOtlpTestRow {
  readonly id: string;
  readonly endpoint_url: string;
  readonly auth_header_name: string;
}

interface EncryptedSecretRow {
  readonly ciphertext: string;
  readonly iv: string;
}

interface UserOtlpPrefsRow {
  readonly platform_otlp_opt_out: number;
  readonly platform_fields_json: string;
  readonly user_fields_json: string;
}

function parseUserOtlpPrefsRow(value: unknown): UserOtlpPrefsRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const optOut = parseFiniteNumber(rec["platform_otlp_opt_out"]);
  const platformFieldsJson = parseString(rec["platform_fields_json"]);
  const userFieldsJson = parseString(rec["user_fields_json"]);
  if (optOut === null || platformFieldsJson === null || userFieldsJson === null) {
    return null;
  }
  return {
    platform_otlp_opt_out: optOut,
    platform_fields_json: platformFieldsJson,
    user_fields_json: userFieldsJson,
  };
}

function toUserOtlpPreferences(row: UserOtlpPrefsRow | null): UserOtlpPreferences {
  if (row === null) {
    return DEFAULT_USER_OTLP_PREFERENCES;
  }
  return {
    platformOptOut: row.platform_otlp_opt_out === 1,
    platformFields: parseOtlpExportFields(row.platform_fields_json, DEFAULT_PLATFORM_OTLP_FIELDS),
    userFields: parseOtlpExportFields(row.user_fields_json, DEFAULT_USER_OTLP_FIELDS),
  };
}

function parseStrictFieldsInput(
  raw: unknown,
  fallback: OtlpExportFields,
): OtlpExportFields | null {
  if (raw === undefined) {
    return fallback;
  }
  const rec = parseRecord(raw);
  if (rec === null) {
    return null;
  }
  const model = rec["model"] === undefined ? fallback.model : parseBoolean(rec["model"]);
  const tokens = rec["tokens"] === undefined ? fallback.tokens : parseBoolean(rec["tokens"]);
  const routing = rec["routing"] === undefined ? fallback.routing : parseBoolean(rec["routing"]);
  const content = rec["content"] === undefined ? fallback.content : parseBoolean(rec["content"]);
  if (model === null || tokens === null || routing === null || content === null) {
    return null;
  }
  return { model, tokens, routing, content };
}

function parseUserOtlpRow(value: unknown): UserOtlpRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const name = parseString(rec["name"]);
  const enabled = parseFiniteNumber(rec["enabled"]);
  const endpointUrl = parseString(rec["endpoint_url"]);
  const authHeaderName = parseString(rec["auth_header_name"]);
  const hasAuth = parseFiniteNumber(rec["has_auth"]);
  const updatedAt = parseFiniteNumber(rec["updated_at"]);
  const createdAt = parseFiniteNumber(rec["created_at"]);
  if (
    id === null ||
    name === null ||
    enabled === null ||
    endpointUrl === null ||
    authHeaderName === null ||
    hasAuth === null ||
    updatedAt === null ||
    createdAt === null
  ) {
    return null;
  }
  return {
    id,
    name,
    enabled,
    endpoint_url: endpointUrl,
    auth_header_name: authHeaderName,
    has_auth: hasAuth,
    updated_at: updatedAt,
    created_at: createdAt,
  };
}

function parseUserOtlpTestRow(value: unknown): UserOtlpTestRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const endpointUrl = parseString(rec["endpoint_url"]);
  const authHeaderName = parseString(rec["auth_header_name"]);
  if (id === null || endpointUrl === null || authHeaderName === null) {
    return null;
  }
  return { id, endpoint_url: endpointUrl, auth_header_name: authHeaderName };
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

function userSecretKey(userId: string): string {
  return `otlp.user.${userId}.authorization`;
}

function userDestId(userId: string): string {
  return `otlp_user_${userId}`;
}

/**
 * Registers signed-in user routes for managing at most one custom OTLP/HTTP JSON
 * observability destination scoped strictly to that user's own turns.
 */
export function registerWorkspaceUserOtlpRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: AppVariables }>,
): void {
  app.get("/api/me/observability/destination", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const secretKey = userSecretKey(auth.session.userId);
    const [destRes, prefsRes] = await auth.db.batch([
      auth.db
        .prepare(
          `SELECT d.id, d.name, d.enabled, d.endpoint_url, d.auth_header_name,
                  CASE WHEN s.key IS NOT NULL THEN 1 ELSE 0 END AS has_auth,
                  d.updated_at, d.created_at
           FROM otlp_destinations d
           JOIN otlp_destination_owners o ON o.destination_id = d.id
           LEFT JOIN encrypted_secrets s ON s.key = ?2
           WHERE o.owner_user_id = ?1
           ORDER BY d.updated_at DESC
           LIMIT 1`,
        )
        .bind(auth.session.userId, secretKey),
      auth.db
        .prepare(
          `SELECT platform_otlp_opt_out, platform_fields_json, user_fields_json
           FROM user_otlp_preferences
           WHERE user_id = ?1
           LIMIT 1`,
        )
        .bind(auth.session.userId),
    ]);

    const parsed = readBatchRows(destRes, parseUserOtlpRow)[0] ?? null;
    const prefsRow = readBatchRows(prefsRes, parseUserOtlpPrefsRow)[0] ?? null;
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: {
          destination:
            parsed !== null
              ? {
                  id: parsed.id,
                  name: parsed.name,
                  enabled: parsed.enabled === 1,
                  endpointUrl: parsed.endpoint_url,
                  authHeaderName: parsed.auth_header_name,
                  hasAuth: parsed.has_auth === 1,
                  updatedAt: parsed.updated_at,
                  createdAt: parsed.created_at,
                }
              : null,
          preferences: toUserOtlpPreferences(prefsRow),
        },
        message:
          parsed !== null
            ? "Custom OTLP destination loaded."
            : "No custom OTLP destination configured.",
      }),
    );
  });

  app.put("/api/me/observability/preferences", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    const bounded = await readBoundedJsonRecord(c, 8 * 1024);
    if (!bounded.ok) {
      return bounded.response;
    }
    const body = bounded.data;
    if (body === null) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_OTLP_PREFERENCES",
          message: "Request body must be a JSON object.",
          retryable: false,
        }),
      );
    }
    const existingRow = parseUserOtlpPrefsRow(
      await auth.db
        .prepare(
          `SELECT platform_otlp_opt_out, platform_fields_json, user_fields_json
           FROM user_otlp_preferences
           WHERE user_id = ?1
           LIMIT 1`,
        )
        .bind(auth.session.userId)
        .first<unknown>(),
    );
    const existing = toUserOtlpPreferences(existingRow);
    const platformOptOut =
      body["platformOptOut"] === undefined
        ? existing.platformOptOut
        : parseBoolean(body["platformOptOut"]);
    const platformFields = parseStrictFieldsInput(body["platformFields"], existing.platformFields);
    const userFields = parseStrictFieldsInput(body["userFields"], existing.userFields);
    if (platformOptOut === null || platformFields === null || userFields === null) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_OTLP_PREFERENCES",
          message: "OTLP preference flags must be booleans.",
          retryable: false,
        }),
      );
    }

    const now = Date.now();
    await auth.db
      .prepare(
        `INSERT INTO user_otlp_preferences (
           user_id, platform_otlp_opt_out, platform_fields_json, user_fields_json, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(user_id) DO UPDATE SET
           platform_otlp_opt_out = excluded.platform_otlp_opt_out,
           platform_fields_json = excluded.platform_fields_json,
           user_fields_json = excluded.user_fields_json,
           updated_at = excluded.updated_at`,
      )
      .bind(
        auth.session.userId,
        platformOptOut ? 1 : 0,
        JSON.stringify(platformFields),
        JSON.stringify(userFields),
        now,
      )
      .run();

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { platformOptOut, platformFields, userFields },
        message: "OTLP export preferences saved.",
      }),
    );
  });

  app.put("/api/me/observability/destination", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    const bounded = await readBoundedJsonRecord(c, 16 * 1024);
    if (!bounded.ok) {
      return bounded.response;
    }
    const body = bounded.data;
    const name = asTrimmedString(body?.["name"]);
    const endpointUrl = asTrimmedString(body?.["endpointUrl"]);
    const authHeaderName = asTrimmedString(body?.["authHeaderName"]) || "Authorization";
    const rawAuthorization = asTrimmedString(body?.["authorization"]);
    const { value: authorization, normalized: authSchemeNormalized } = normalizeOtlpAuthHeader(
      endpointUrl,
      authHeaderName,
      rawAuthorization,
    );
    const clearAuth = body?.["clearAuth"] === true;
    const enabled = body?.["enabled"] === false ? 0 : 1;

    if (name.length === 0 || name.length > 80 || endpointUrl.length === 0 || endpointUrl.length > 512) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_DESTINATION",
          message: "name (1-80 chars) and endpointUrl (1-512 chars) are required.",
          retryable: false,
        }),
      );
    }
    if (authHeaderName.length > 64 || isReservedOutboundHeader(authHeaderName)) {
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

    const userId = auth.session.userId;
    const destId = userDestId(userId);
    const secretKey = userSecretKey(userId);
    const now = Date.now();

    const stmts: D1PreparedStatement[] = [
      auth.db
        .prepare(
          `DELETE FROM otlp_destinations
           WHERE id IN (
             SELECT destination_id FROM otlp_destination_owners
             WHERE owner_user_id = ?1 AND destination_id <> ?2
           )`,
        )
        .bind(userId, destId),
      auth.db
        .prepare(
          `INSERT INTO otlp_destinations
           (id, name, enabled, endpoint_url, auth_header_name, headers_json, resource_attrs_json, updated_by, updated_at, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, '{}', '{}', ?6, ?7, ?7)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             enabled = excluded.enabled,
             endpoint_url = excluded.endpoint_url,
             auth_header_name = excluded.auth_header_name,
             updated_by = excluded.updated_by,
             updated_at = excluded.updated_at
           WHERE EXISTS (
             SELECT 1 FROM otlp_destination_owners o
             WHERE o.destination_id = otlp_destinations.id AND o.owner_user_id = ?6
           )`,
        )
        .bind(destId, name, enabled, endpointUrl, authHeaderName, userId, now),
      auth.db
        .prepare(
          `INSERT OR IGNORE INTO otlp_destination_owners (destination_id, owner_user_id, created_at)
           VALUES (?1, ?2, ?3)`,
        )
        .bind(destId, userId, now),
    ];

    if (authorization.length > 0) {
      const encrypted = await encryptWithAad(authorization, encryptionKey, secretKey);
      stmts.push(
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
          .bind(
            secretKey,
            encrypted.ciphertext,
            encrypted.iv,
            c.env.CREDENTIAL_KEY_VERSION ?? "v1",
            maskSecretHint(authorization),
            userId,
            now,
          ),
      );
    } else if (clearAuth) {
      stmts.push(auth.db.prepare(`DELETE FROM encrypted_secrets WHERE key = ?1`).bind(secretKey));
    }

    await auth.db.batch(stmts);
    const hasAuthRow = await auth.db
      .prepare(`SELECT 1 AS ok FROM encrypted_secrets WHERE key = ?1 LIMIT 1`)
      .bind(secretKey)
      .first<{ ok: number }>();

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: {
          id: destId,
          name,
          enabled: enabled === 1,
          endpointUrl,
          authHeaderName,
          hasAuth: hasAuthRow !== null,
          authSchemeNormalized,
          updatedAt: now,
          createdAt: now,
        },
        message: "Custom OTLP destination saved.",
      }),
    );
  });

  app.post("/api/me/observability/destination/test", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }

    const userId = auth.session.userId;
    const secretKey = userSecretKey(userId);
    const sinceMs = Date.now() - ONE_MINUTE_MS;
    const [rateRes, destRes, secretRes] = await auth.db.batch([
      auth.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM request_logs
           WHERE user_id = ?1 AND route = '/api/me/observability/destination/test' AND created_at > ?2`,
        )
        .bind(userId, sinceMs),
      auth.db
        .prepare(
          `SELECT d.id, d.endpoint_url, d.auth_header_name
           FROM otlp_destinations d
           JOIN otlp_destination_owners o ON o.destination_id = d.id
           WHERE o.owner_user_id = ?1 ORDER BY d.updated_at DESC LIMIT 1`,
        )
        .bind(userId),
      auth.db
        .prepare(`SELECT ciphertext, iv FROM encrypted_secrets WHERE key = ?1 LIMIT 1`)
        .bind(secretKey),
    ]);

    const rateRec = parseRecord((rateRes?.results ?? [])[0]);
    const recentTests = parseFiniteNumber(rateRec?.["cnt"]) ?? 0;
    if (recentTests >= TEST_RATE_LIMIT_PER_MIN) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 429,
          responseCode: "OTLP_TEST_RATE_LIMITED",
          message: "Too many OTLP test requests. Wait a minute and try again.",
          retryable: true,
        }),
      );
    }

    const dest = readBatchRows(destRes, parseUserOtlpTestRow)[0] ?? null;
    if (dest === null) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 404,
          responseCode: "DESTINATION_NOT_FOUND",
          message: "Save a custom OTLP destination first.",
          retryable: false,
        }),
      );
    }

    const secretRow = readBatchRows(secretRes, parseEncryptedSecretRow)[0] ?? null;
    let authHeaderValue: string | undefined;
    if (secretRow !== null) {
      const encryptionKey = c.env.CREDENTIAL_ENCRYPTION_KEY ?? "";
      if (encryptionKey.length === 0) {
        return jsonResponse(
          requestId,
          okEnvelope({
            requestId,
            data: {
              destinationId: dest.id,
              ok: false,
              error: "CREDENTIAL_ENCRYPTION_KEY is not configured.",
            },
            message: "Test span failed.",
          }),
        );
      }
      try {
        authHeaderValue = await decryptWithAad(secretRow, encryptionKey, secretKey);
      } catch {
        return jsonResponse(
          requestId,
          okEnvelope({
            requestId,
            data: {
              destinationId: dest.id,
              ok: false,
              error: "Stored authorization secret could not be decrypted. Re-save it.",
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
      name: "prismoar.user_otlp_test",
      requestId,
      startTimeUnixNano: nowNano,
      endTimeUnixNano: nowNano,
      attributes: { "prismoar.probe": true, "prismoar.test": true },
    });
    const [result] = await exportToDestinations(
      [
        {
          id: dest.id,
          endpointUrl: dest.endpoint_url,
          authHeaderName: dest.auth_header_name,
          authHeaderValue,
        },
      ],
      payload,
      1,
    );
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: result ?? { destinationId: dest.id, ok: false, error: "No result" },
        message: result?.ok === true ? "Test span delivered." : "Test span failed.",
      }),
    );
  });

  app.delete("/api/me/observability/destination", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    const userId = auth.session.userId;
    const [delDestRes] = await auth.db.batch([
      auth.db
        .prepare(
          `DELETE FROM otlp_destinations
           WHERE id IN (
             SELECT destination_id FROM otlp_destination_owners WHERE owner_user_id = ?1
           )`,
        )
        .bind(userId),
      auth.db.prepare(`DELETE FROM encrypted_secrets WHERE key = ?1`).bind(userSecretKey(userId)),
    ]);
    if ((delDestRes?.meta.changes ?? 0) === 0) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 404,
          responseCode: "DESTINATION_NOT_FOUND",
          message: "Custom OTLP destination not found.",
          retryable: false,
        }),
      );
    }
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { deleted: true },
        message: "Custom OTLP destination deleted.",
      }),
    );
  });
}
