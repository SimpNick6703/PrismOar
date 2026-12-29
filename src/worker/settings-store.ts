import { parseRecord, parseString } from "../shared/runtime-guards.js";
import type { CreditPolicy } from "./credits.js";

const PROTECTED_SECRET_KEYS = new Set<string>([
  "CREDENTIAL_ENCRYPTION_KEY",
  "API_AUTH_SECRET",
  "OAUTH_DISCORD_CLIENT_SECRET",
  "OAUTH_GITHUB_CLIENT_SECRET",
]);

/**
 * Returns the trailing 4 characters as a non-sensitive secret hint (or empty string if short).
 */
export function maskSecretHint(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length < 4) {
    return "";
  }
  return trimmed.slice(-4);
}

/**
 * Returns true when a secret key is protected from deletion via the Admin UI to prevent lockout.
 */
export function isProtectedSecretKey(key: string): boolean {
  return PROTECTED_SECRET_KEYS.has(key);
}

/**
 * Reads a JSON-encoded runtime setting from app_settings or returns the provided fallback.
 */
export async function getAppSetting(
  db: D1Database,
  key: string,
): Promise<unknown> {
  const row = await db
    .prepare(`SELECT value_json FROM app_settings WHERE key = ?1`)
    .bind(key)
    .first<{ value_json: string }>();
  if (row === null) {
    return undefined;
  }
  try {
    return JSON.parse(row.value_json) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Prepares an upsert statement for app_settings for standalone or db.batch() use.
 */
export function buildSetAppSettingStatement(
  db: D1Database,
  key: string,
  value: unknown,
  actorUserId: string,
  nowMs = Date.now(),
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO app_settings (key, value_json, updated_by, updated_at)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
    )
    .bind(key, JSON.stringify(value), actorUserId, nowMs);
}

/**
 * Writes a runtime setting to app_settings.
 */
export async function setAppSetting(
  db: D1Database,
  key: string,
  value: unknown,
  actorUserId: string,
  nowMs = Date.now(),
): Promise<void> {
  await buildSetAppSettingStatement(db, key, value, actorUserId, nowMs).run();
}

export interface AppSettingRow {
  readonly key: string;
  readonly value_json: string;
}

/**
 * Runtime row parser for SELECT key, value_json FROM app_settings rows.
 */
export function parseAppSettingRow(value: unknown): AppSettingRow | null {
  const rec = parseRecord(value);
  if (rec === null) {
    return null;
  }
  const key = parseString(rec["key"]);
  const valueJson = parseString(rec["value_json"]);
  if (key === null || valueJson === null) {
    return null;
  }
  return { key, value_json: valueJson };
}

/**
 * Parses app_settings rows into a key-to-decoded-value map with safe per-row JSON.parse handling.
 */
export function parseAppSettingsRows(
  rows: readonly AppSettingRow[],
): ReadonlyMap<string, unknown> {
  const parsed = new Map<string, unknown>();
  for (const row of rows) {
    try {
      parsed.set(row.key, JSON.parse(row.value_json) as unknown);
    } catch {
      // Ignore malformed JSON rows to match getAppSetting returning undefined.
    }
  }
  return parsed;
}

/**
 * Prepares a bounded multi-key app_settings read statement for standalone or db.batch() use.
 */
export function buildGetAppSettingsStatement(
  db: D1Database,
  keys: readonly string[],
): D1PreparedStatement {
  const placeholders = keys.map((_, idx) => `?${idx + 1}`).join(", ");
  const limitParam = `?${keys.length + 1}`;
  return db
    .prepare(
      `SELECT key, value_json
       FROM app_settings
       WHERE key IN (${placeholders})
       LIMIT ${limitParam}`,
    )
    .bind(...keys, keys.length);
}

/**
 * Reads multiple JSON-encoded runtime settings from app_settings in a single bounded D1 query.
 */
export async function getAppSettings(
  db: D1Database,
  keys: readonly string[],
): Promise<ReadonlyMap<string, unknown>> {
  const uniqueKeys = Array.from(new Set(keys));
  if (uniqueKeys.length === 0) {
    return new Map<string, unknown>();
  }
  const res = await buildGetAppSettingsStatement(db, uniqueKeys).all<AppSettingRow>();
  return parseAppSettingsRows(res.results ?? []);
}

/**
 * Parses app_settings rows for credits.daily_limit_inr and credits.expires_at into a CreditPolicy.
 */
export function parseCreditPolicyRows(
  rows: readonly AppSettingRow[],
  nowMs = Date.now(),
): CreditPolicy {
  let limitRaw: unknown;
  let expiresRaw: unknown;
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.value_json) as unknown;
    } catch {
      parsed = undefined;
    }
    if (row.key === "credits.daily_limit_inr") {
      limitRaw = parsed;
    } else if (row.key === "credits.expires_at") {
      expiresRaw = parsed;
    }
  }
  return {
    dailyLimitInr: typeof limitRaw === "number" && Number.isFinite(limitRaw) ? limitRaw : 0,
    expiresAtIso: typeof expiresRaw === "string" ? expiresRaw : "",
    nowMs,
  };
}

/**
 * Reads the dynamic hosted credit policy from D1 app_settings without hardcoding limits.
 */
export async function getCreditPolicy(
  db: D1Database,
  nowMs = Date.now(),
): Promise<CreditPolicy> {
  const res = await db
    .prepare(
      `SELECT key, value_json
       FROM app_settings
       WHERE key IN (?1, ?2)
       LIMIT 2`,
    )
    .bind("credits.daily_limit_inr", "credits.expires_at")
    .all<AppSettingRow>();
  return parseCreditPolicyRows(res.results ?? [], nowMs);
}
