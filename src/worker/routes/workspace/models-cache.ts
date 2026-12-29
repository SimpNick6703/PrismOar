import { sha256Hex } from "../../crypto.js";
import { fetchModels, type ModelMetadata } from "../../providers/ai/openai-compat.js";
import { getAppSetting, type AppSettingRow } from "../../settings-store.js";
import type { ResolvedAiCreds } from "./ai-credentials.js";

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
