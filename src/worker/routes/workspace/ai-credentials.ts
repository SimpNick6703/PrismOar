import { errorEnvelope, type ApiEnvelope } from "../../../shared/api-envelope.js";
import { isNullableString, parseRecord, parseString } from "../../../shared/runtime-guards.js";
import { decryptWithAad, sha256Hex } from "../../crypto.js";
import { readBatchRows } from "../../d1-rows.js";
import type { AppEnv } from "../../env.js";
import { jsonResponse, type AppContext } from "../../http-utils.js";
import {
  D1IdempotencyStore,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  withIdempotency,
} from "../../idempotency.js";
import { fetchModels, type ModelMetadata } from "../../providers/ai/openai-compat.js";
import { getAppSetting, type AppSettingRow } from "../../settings-store.js";

export const THIRTY_DAYS_MS = 30 * 86_400_000;
export const FIFTEEN_DAYS_MS = 15 * 86_400_000;
export const TWENTY_FOUR_HOURS_MS = 86_400_000;
export const VALID_PLAN_TIERS = new Set<string>(["payg", "pro", "growth", "business", "custom"]);

const MODELS_CACHE_TTL_MS = 300_000;
const MODELS_CACHE_MAX_ENTRIES = 64;
const HOSTED_MODELS_CACHE_TTL_MS = 5 * 60_000;
const MAX_HOSTED_MODELS_CACHE_ENTRIES = 16;

interface HostedModelsCacheEntry {
  readonly modelIds: ReadonlySet<string>;
  readonly expiresAt: number;
}

const hostedModelsCache = new Map<string, HostedModelsCacheEntry>();

/**
 * Clears the in-memory hosted model allowlist cache (intended for deterministic tests).
 */
export function clearHostedModelsCache(): void {
  hostedModelsCache.clear();
}

export function getCachedHostedModelIds(baseUrl: string, nowMs: number): ReadonlySet<string> | null {
  const entry = hostedModelsCache.get(baseUrl);
  if (entry === undefined) {
    return null;
  }
  if (entry.expiresAt <= nowMs) {
    hostedModelsCache.delete(baseUrl);
    return null;
  }
  return entry.modelIds;
}

export function setCachedHostedModelIds(
  baseUrl: string,
  modelIds: readonly string[],
  nowMs: number,
): ReadonlySet<string> {
  if (hostedModelsCache.size >= MAX_HOSTED_MODELS_CACHE_ENTRIES && !hostedModelsCache.has(baseUrl)) {
    hostedModelsCache.clear();
  }
  const idSet = new Set<string>(modelIds);
  hostedModelsCache.set(baseUrl, {
    modelIds: idSet,
    expiresAt: nowMs + HOSTED_MODELS_CACHE_TTL_MS,
  });
  return idSet;
}

export function parseHostedAllowedModelsValue(raw: unknown): readonly string[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  return raw
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function parseHostedAllowedModelsRows(rows: readonly AppSettingRow[]): readonly string[] | null {
  const row = rows.find((item) => item.key === "ai.hosted_allowed_models");
  if (row === undefined) {
    return null;
  }
  try {
    return parseHostedAllowedModelsValue(JSON.parse(row.value_json) as unknown);
  } catch {
    return null;
  }
}

export async function getHostedAllowedModels(db: D1Database): Promise<readonly string[] | null> {
  const raw = await getAppSetting(db, "ai.hosted_allowed_models");
  return parseHostedAllowedModelsValue(raw);
}

interface ModelsCacheEntry {
  readonly models: readonly ModelMetadata[];
  readonly expiresAt: number;
}

const modelsCatalogCache = new Map<string, ModelsCacheEntry>();

/**
 * Clears the isolate-level /api/models catalog cache (used by unit tests).
 */
export function clearModelsCatalogCache(): void {
  modelsCatalogCache.clear();
}

export interface ResolvedAiCreds {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly source: "hosted" | "byok_saved" | "byok_session";
  readonly preferredModel: string;
}

export async function fetchModelsCached(
  creds: ResolvedAiCreds,
  nowMs: number,
): Promise<readonly ModelMetadata[]> {
  const cacheKey = await sha256Hex(`${creds.source}:${creds.baseUrl}:${creds.apiKey}`);
  const existing = modelsCatalogCache.get(cacheKey);
  if (existing !== undefined) {
    if (existing.expiresAt > nowMs) {
      return existing.models;
    }
    modelsCatalogCache.delete(cacheKey);
  }

  const fetched = await fetchModels({ baseUrl: creds.baseUrl, apiKey: creds.apiKey });

  for (const [key, entry] of modelsCatalogCache.entries()) {
    if (entry.expiresAt <= nowMs) {
      modelsCatalogCache.delete(key);
    }
  }
  while (modelsCatalogCache.size >= MODELS_CACHE_MAX_ENTRIES) {
    const oldestKey = modelsCatalogCache.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    modelsCatalogCache.delete(oldestKey);
  }
  modelsCatalogCache.set(cacheKey, {
    models: fetched,
    expiresAt: nowMs + MODELS_CACHE_TTL_MS,
  });
  return fetched;
}

export function parseJsonRecord(rawText: string): Record<string, unknown> | null {
  if (rawText.trim().length === 0) {
    return null;
  }
  try {
    return parseRecord(JSON.parse(rawText));
  } catch {
    return null;
  }
}

export type OptionalJsonRecordResult =
  | { readonly kind: "empty" }
  | { readonly kind: "ok"; readonly record: Record<string, unknown> }
  | { readonly kind: "invalid" };

/**
 * Strictly parses an optional JSON object body, distinguishing empty or whitespace-only
 * bodies from malformed JSON or non-object JSON values.
 */
export function parseOptionalJsonRecord(rawText: string): OptionalJsonRecordResult {
  if (rawText.trim().length === 0) {
    return { kind: "empty" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch {
    return { kind: "invalid" };
  }
  const record = parseRecord(parsed);
  if (record === null) {
    return { kind: "invalid" };
  }
  return { kind: "ok", record };
}

/**
 * Trims an optional X-Sarvam-Key session header and returns null when blank.
 */
export function normalizeSessionApiKey(rawKey: string | null | undefined): string | null {
  if (typeof rawKey !== "string") {
    return null;
  }
  const trimmed = rawKey.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export async function runWithOptionalIdempotency(
  c: AppContext,
  db: D1Database,
  userId: string,
  scope: string,
  payloadJson: string,
  handler: () => Promise<ApiEnvelope<unknown>>,
): Promise<Response> {
  const requestId = c.get("requestId");
  const rawKey = (c.req.header("Idempotency-Key") ?? "").trim();
  if (rawKey.length === 0) {
    const envelope = await handler();
    return jsonResponse(envelope.requestId, envelope);
  }
  if (rawKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    return jsonResponse<null>(
      requestId,
      errorEnvelope({
        requestId,
        statusCode: 400,
        responseCode: "INVALID_IDEMPOTENCY_KEY",
        message: `Idempotency-Key must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters.`,
        retryable: false,
      }),
    );
  }
  const store = new D1IdempotencyStore(db);
  const result = await withIdempotency<unknown>(
    store,
    {
      scope,
      userId,
      key: rawKey,
      payloadJson,
      requestId,
    },
    parseRecord,
    handler,
  );
  return jsonResponse(result.envelope.requestId, result.envelope);
}

export async function resolveAiCredentials(
  db: D1Database,
  env: AppEnv,
  userId: string,
  sessionApiKey: string | null,
  nowMs: number,
): Promise<ResolvedAiCreds | null> {
  const hostedBase = (env.HOSTED_AI_BASE_URL ?? "https://api.sarvam.ai/v2").trim();
  const normalizedSessionKey = normalizeSessionApiKey(sessionApiKey);
  if (normalizedSessionKey !== null) {
    return {
      baseUrl: hostedBase,
      apiKey: normalizedSessionKey,
      source: "byok_session",
      preferredModel: "sarvam-105b",
    };
  }
  if (env.CREDENTIAL_ENCRYPTION_KEY !== undefined && env.CREDENTIAL_ENCRYPTION_KEY.length > 0) {
    const saved = await db
      .prepare(
        `SELECT ciphertext, iv, preferred_model
         FROM byok_credentials
         WHERE user_id = ?1 AND expires_at > ?2`,
      )
      .bind(userId, nowMs)
      .first<{ ciphertext: string; iv: string; preferred_model: string | null }>();
    if (saved !== null) {
      try {
        const apiKey = await decryptWithAad(
          { ciphertext: saved.ciphertext, iv: saved.iv },
          env.CREDENTIAL_ENCRYPTION_KEY,
          userId,
        );
        return {
          baseUrl: hostedBase,
          apiKey,
          source: "byok_saved",
          preferredModel: saved.preferred_model ?? "sarvam-105b",
        };
      } catch {
        // Fall through to hosted key if decryption key rotated.
      }
    }
  }
  if (env.SARVAM_API_KEY !== undefined && env.SARVAM_API_KEY.length > 0) {
    return {
      baseUrl: hostedBase,
      apiKey: env.SARVAM_API_KEY,
      source: "hosted",
      preferredModel: "sarvam-105b",
    };
  }
  return null;
}

export interface SavedByokRow {
  readonly ciphertext: string;
  readonly iv: string;
  readonly preferred_model: string | null;
}

export function parseSavedByokRow(value: unknown): SavedByokRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const ciphertext = parseString(rec["ciphertext"]);
  const iv = parseString(rec["iv"]);
  const preferredModel = rec["preferred_model"];
  if (ciphertext === null || iv === null || !isNullableString(preferredModel)) return null;
  return { ciphertext, iv, preferred_model: preferredModel };
}

export function parseAppSettingRow(value: unknown): AppSettingRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const key = parseString(rec["key"]);
  const valueJson = parseString(rec["value_json"]);
  if (key === null || valueJson === null) return null;
  return { key, value_json: valueJson };
}

/**
 * Builds the bounded D1 statement to fetch a user's active encrypted BYOK credential.
 */
export function buildSavedByokStatement(
  db: D1Database,
  userId: string,
  nowMs: number,
): D1PreparedStatement {
  return db
    .prepare(
      `SELECT ciphertext, iv, preferred_model
       FROM byok_credentials
       WHERE user_id = ?1 AND expires_at > ?2
       LIMIT 1`,
    )
    .bind(userId, nowMs);
}

/**
 * Resolves AI credentials from an optional session key, a pre-fetched saved BYOK row,
 * or the hosted SARVAM_API_KEY fallback while preserving exact precedence and AAD decryption.
 */
export async function resolveAiCredentialsFromSavedRow(
  env: AppEnv,
  userId: string,
  sessionApiKey: string | null,
  saved: SavedByokRow | null,
): Promise<ResolvedAiCreds | null> {
  const hostedBase = (env.HOSTED_AI_BASE_URL ?? "https://api.sarvam.ai/v2").trim();
  const normalizedSessionKey = normalizeSessionApiKey(sessionApiKey);
  if (normalizedSessionKey !== null) {
    return {
      baseUrl: hostedBase,
      apiKey: normalizedSessionKey,
      source: "byok_session",
      preferredModel: "sarvam-105b",
    };
  }
  const encryptionKey = env.CREDENTIAL_ENCRYPTION_KEY;
  if (saved !== null && encryptionKey !== undefined && encryptionKey.length > 0) {
    try {
      const apiKey = await decryptWithAad(
        { ciphertext: saved.ciphertext, iv: saved.iv },
        encryptionKey,
        userId,
      );
      return {
        baseUrl: hostedBase,
        apiKey,
        source: "byok_saved",
        preferredModel: saved.preferred_model ?? "sarvam-105b",
      };
    } catch {
      // Fall through to hosted key if decryption key rotated.
    }
  }
  if (env.SARVAM_API_KEY !== undefined && env.SARVAM_API_KEY.length > 0) {
    return {
      baseUrl: hostedBase,
      apiKey: env.SARVAM_API_KEY,
      source: "hosted",
      preferredModel: "sarvam-105b",
    };
  }
  return null;
}

export interface ResolvedAiCredsWithAllowlist {
  readonly creds: ResolvedAiCreds | null;
  readonly hostedAllowedModels: readonly string[] | null;
}

/**
 * Resolves AI credentials and (when hosted credentials are configured) the hosted model allowlist
 * in at most a single D1 db.batch() round-trip.
 */
export async function resolveAiCredentialsWithAllowlist(
  db: D1Database,
  env: AppEnv,
  userId: string,
  sessionApiKey: string | null,
  nowMs: number,
): Promise<ResolvedAiCredsWithAllowlist> {
  const hostedBase = (env.HOSTED_AI_BASE_URL ?? "https://api.sarvam.ai/v2").trim();
  if (sessionApiKey !== null && sessionApiKey.length > 0) {
    return {
      creds: {
        baseUrl: hostedBase,
        apiKey: sessionApiKey,
        source: "byok_session",
        preferredModel: "sarvam-105b",
      },
      hostedAllowedModels: null,
    };
  }

  const encryptionKey = env.CREDENTIAL_ENCRYPTION_KEY;
  const hasEncryptionKey = encryptionKey !== undefined && encryptionKey.length > 0;
  const sarvamApiKey = env.SARVAM_API_KEY;
  const hasHostedKey = sarvamApiKey !== undefined && sarvamApiKey.length > 0;

  if (!hasEncryptionKey && !hasHostedKey) {
    return { creds: null, hostedAllowedModels: null };
  }

  const batchStmts: D1PreparedStatement[] = [];
  let byokBatchIndex = -1;
  let allowlistBatchIndex = -1;

  if (hasEncryptionKey) {
    byokBatchIndex = batchStmts.length;
    batchStmts.push(
      db
        .prepare(
          `SELECT ciphertext, iv, preferred_model
           FROM byok_credentials
           WHERE user_id = ?1 AND expires_at > ?2
           LIMIT 1`,
        )
        .bind(userId, nowMs),
    );
  }

  if (hasHostedKey) {
    allowlistBatchIndex = batchStmts.length;
    batchStmts.push(
      db
        .prepare(
          `SELECT key, value_json
           FROM app_settings
           WHERE key = ?1
           LIMIT 1`,
        )
        .bind("ai.hosted_allowed_models"),
    );
  }

  const batchResults = await db.batch(batchStmts);

  if (byokBatchIndex >= 0 && hasEncryptionKey) {
    const savedRows = readBatchRows(batchResults[byokBatchIndex], parseSavedByokRow);
    const saved = savedRows[0] ?? null;
    if (saved !== null) {
      try {
        const apiKey = await decryptWithAad(
          { ciphertext: saved.ciphertext, iv: saved.iv },
          encryptionKey,
          userId,
        );
        return {
          creds: {
            baseUrl: hostedBase,
            apiKey,
            source: "byok_saved",
            preferredModel: saved.preferred_model ?? "sarvam-105b",
          },
          hostedAllowedModels: null,
        };
      } catch {
        // Fall through to hosted key if decryption key rotated.
      }
    }
  }

  if (hasHostedKey) {
    const allowlistRows =
      allowlistBatchIndex >= 0
        ? readBatchRows(batchResults[allowlistBatchIndex], parseAppSettingRow)
        : [];
    const hostedAllowedModels =
      allowlistBatchIndex >= 0 ? parseHostedAllowedModelsRows(allowlistRows) : null;
    return {
      creds: {
        baseUrl: hostedBase,
        apiKey: sarvamApiKey,
        source: "hosted",
        preferredModel: "sarvam-105b",
      },
      hostedAllowedModels,
    };
  }

  return { creds: null, hostedAllowedModels: null };
}
