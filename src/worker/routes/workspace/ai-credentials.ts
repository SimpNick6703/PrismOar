import { isNullableString, parseRecord, parseString } from "../../../shared/runtime-guards.js";
import { decryptWithAad } from "../../crypto.js";
import { readBatchRows } from "../../d1-rows.js";
import type { AppEnv } from "../../env.js";
import type { AppSettingRow } from "../../settings-store.js";
import { parseHostedAllowedModelsRows } from "./models-cache.js";

export interface ResolvedAiCreds {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly source: "hosted" | "byok_saved" | "byok_session";
  readonly preferredModel: string;
}

export interface SavedByokRow {
  readonly ciphertext: string;
  readonly iv: string;
  readonly preferred_model: string | null;
}

export interface ResolvedAiCredsWithAllowlist {
  readonly creds: ResolvedAiCreds | null;
  readonly hostedAllowedModels: readonly string[] | null;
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

export async function resolveAiCredentials(
  db: D1Database,
  env: AppEnv,
  userId: string,
  sessionApiKey: string | null,
  nowMs: number,
): Promise<ResolvedAiCreds | null> {
  const normalizedSessionKey = normalizeSessionApiKey(sessionApiKey);
  if (normalizedSessionKey !== null) {
    return resolveAiCredentialsFromSavedRow(env, userId, normalizedSessionKey, null);
  }
  let saved: SavedByokRow | null = null;
  if (env.CREDENTIAL_ENCRYPTION_KEY !== undefined && env.CREDENTIAL_ENCRYPTION_KEY.length > 0) {
    saved = parseSavedByokRow(await buildSavedByokStatement(db, userId, nowMs).first<unknown>());
  }
  return resolveAiCredentialsFromSavedRow(env, userId, null, saved);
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
  const normalizedSessionKey = normalizeSessionApiKey(sessionApiKey);
  if (normalizedSessionKey !== null) {
    return {
      creds: await resolveAiCredentialsFromSavedRow(env, userId, normalizedSessionKey, null),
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
    batchStmts.push(buildSavedByokStatement(db, userId, nowMs));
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
  const saved =
    byokBatchIndex >= 0
      ? (readBatchRows(batchResults[byokBatchIndex], parseSavedByokRow)[0] ?? null)
      : null;

  const creds = await resolveAiCredentialsFromSavedRow(env, userId, null, saved);
  if (creds?.source === "hosted") {
    const allowlistRows =
      allowlistBatchIndex >= 0
        ? readBatchRows(batchResults[allowlistBatchIndex], parseAppSettingRow)
        : [];
    const hostedAllowedModels =
      allowlistBatchIndex >= 0 ? parseHostedAllowedModelsRows(allowlistRows) : null;
    return { creds, hostedAllowedModels };
  }

  return { creds, hostedAllowedModels: null };
}
