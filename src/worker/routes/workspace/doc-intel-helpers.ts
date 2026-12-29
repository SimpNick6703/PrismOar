import { errorEnvelope } from "../../../shared/api-envelope.js";
import type { DocIntelProviderId } from "../../../shared/doc-intel.js";
import { isNullableString, parseRecord } from "../../../shared/runtime-guards.js";
import { jsonResponse, setDebugInfo, type AppContext } from "../../http-utils.js";
import { assertSafeHttpsUrl } from "../../security.js";

export const DOC_INTEL_JOB_TTL_MS = 2 * 60 * 60 * 1000;
export const AZURE_CREDENTIAL_SOURCE = "azure_byok";

export type ExplicitProviderParseResult =
  | { readonly ok: true; readonly provider: DocIntelProviderId | null }
  | { readonly ok: false };

/**
 * Parses an explicit provider parameter without querying user_preferences.
 * Returns { ok: true, provider: null } when omitted or blank, and { ok: false } when invalid.
 */
export function parseExplicitProviderParam(raw: string | undefined): ExplicitProviderParseResult {
  if (raw === undefined) {
    return { ok: true, provider: null };
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0) {
    return { ok: true, provider: null };
  }
  if (normalized === "azure") {
    return { ok: true, provider: "azure" };
  }
  if (normalized === "sarvam") {
    return { ok: true, provider: "sarvam" };
  }
  return { ok: false };
}

export interface UserPreferredDocProviderRow {
  readonly doc_intel_provider: string | null;
}

export function parseUserPreferredDocProviderRow(
  value: unknown,
): UserPreferredDocProviderRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const provider = rec["doc_intel_provider"];
  if (!isNullableString(provider)) return null;
  return { doc_intel_provider: provider };
}

export function buildUserPreferredDocProviderStatement(
  db: D1Database,
  userId: string,
): D1PreparedStatement {
  return db
    .prepare(`SELECT doc_intel_provider FROM user_preferences WHERE user_id = ?1 LIMIT 1`)
    .bind(userId);
}

export function resolvePreferredDocProvider(
  row: UserPreferredDocProviderRow | null | undefined,
): DocIntelProviderId {
  return row?.doc_intel_provider === "azure" ? "azure" : "sarvam";
}

export async function recordDocIntelJobOwnership(
  db: D1Database,
  params: {
    readonly jobId: string;
    readonly provider: DocIntelProviderId;
    readonly userId: string;
    readonly credentialSource: string;
    readonly nowMs: number;
  },
): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO doc_intel_jobs (job_id, provider, user_id, credential_source, created_at, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(provider, job_id) DO UPDATE SET
         user_id = excluded.user_id,
         credential_source = excluded.credential_source,
         created_at = excluded.created_at,
         expires_at = excluded.expires_at
       WHERE doc_intel_jobs.expires_at <= excluded.created_at
          OR doc_intel_jobs.user_id = excluded.user_id`,
    )
    .bind(
      params.jobId,
      params.provider,
      params.userId,
      params.credentialSource,
      params.nowMs,
      params.nowMs + DOC_INTEL_JOB_TTL_MS,
    )
    .run();
  return (result.meta.changes ?? 0) === 1;
}

export async function readUserPreferredDocProvider(
  db: D1Database,
  userId: string,
): Promise<DocIntelProviderId> {
  const row = await db
    .prepare(`SELECT doc_intel_provider FROM user_preferences WHERE user_id = ?1`)
    .bind(userId)
    .first<{ doc_intel_provider: string }>();
  return row?.doc_intel_provider === "azure" ? "azure" : "sarvam";
}

export function parseProviderParam(
  raw: string | undefined,
  fallback: DocIntelProviderId,
): DocIntelProviderId | null {
  if (raw === undefined || raw.length === 0) return fallback;
  if (raw === "azure") return "azure";
  if (raw === "sarvam") return "sarvam";
  return null;
}

export type DocIntelDebugStage =
  | "doc_intel_submit"
  | "doc_intel_poll"
  | "doc_intel_credit_settle";

export function recordDocIntelUpstreamDebug(
  c: AppContext,
  stage: DocIntelDebugStage,
  provider: DocIntelProviderId,
  err: unknown,
): void {
  const errName = err instanceof Error ? err.name : "UnknownError";
  const statusMatch = err instanceof Error ? /\bstatus\s+(\d{3})\b/i.exec(err.message) : null;
  setDebugInfo(c, {
    stage,
    provider,
    errorName: errName,
    ...(statusMatch?.[1] !== undefined ? { upstreamStatus: Number(statusMatch[1]) } : {}),
  });
}

export function readAzureSessionHeaders(c: AppContext):
  | { readonly ok: true; readonly endpoint: string; readonly apiKey: string }
  | { readonly ok: false; readonly response: Response } {
  const requestId = c.get("requestId");
  const endpoint = (c.req.header("X-Azure-Doc-Endpoint") ?? "").trim();
  const apiKey = (c.req.header("X-Azure-Doc-Key") ?? "").trim();
  if (endpoint.length === 0 || apiKey.length < 8) {
    return {
      ok: false,
      response: jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "AZURE_CONFIG_REQUIRED",
          message: "Configure your session Azure Document Intelligence endpoint and API key in Settings.",
          retryable: false,
        }),
      ),
    };
  }
  try {
    assertSafeHttpsUrl(endpoint);
  } catch {
    return {
      ok: false,
      response: jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "UNSAFE_ENDPOINT_URL",
          message: "Azure Document Intelligence endpoint must be a valid HTTPS URL on port 443.",
          retryable: false,
        }),
      ),
    };
  }
  return { ok: true, endpoint, apiKey };
}
