import { decryptWithAad } from "../crypto.js";
import type { AppEnv } from "../env.js";
import { buildOtlpTracePayload, exportToDestinations, type OtlpDestinationConfig } from "./otlp-exporter.js";

export interface TurnTraceInput {
  readonly requestId: string;
  readonly userId: string;
  readonly threadId: string;
  readonly model: string;
  readonly credentialSource: string;
  readonly finishReason: string;
  readonly status: "ok" | "error";
  readonly startedAtMs: number;
  readonly endedAtMs: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly prismRoute?: string | undefined;
  readonly prismConfidence?: number | undefined;
}

export interface TraceDestRow {
  readonly id: string;
  readonly owner_user_id: string | null;
  readonly endpoint_url: string;
  readonly auth_header_name: string;
  readonly ciphertext: string | null;
  readonly iv: string | null;
}

/**
 * Builds the single D1 prepared statement fetching enabled platform OTLP
 * destinations (`owner_user_id IS NULL`, max 3) plus the turn owner's single
 * custom destination (`owner_user_id = userId`, max 1).
 */
export function buildTurnOtlpDestinationsStatement(
  db: D1Database,
  userId: string,
): D1PreparedStatement {
  return db
    .prepare(
      `SELECT id, owner_user_id, endpoint_url, auth_header_name, ciphertext, iv
       FROM (
         SELECT d.id, NULL AS owner_user_id, d.endpoint_url, d.auth_header_name,
                s.ciphertext, s.iv, 0 AS priority, d.created_at
         FROM otlp_destinations d
         LEFT JOIN otlp_destination_owners o ON o.destination_id = d.id
         LEFT JOIN encrypted_secrets s ON s.key = ('otlp.' || d.id || '.authorization')
         WHERE o.owner_user_id IS NULL AND d.enabled = 1
         ORDER BY d.created_at ASC
         LIMIT 3
       )
       UNION ALL
       SELECT id, owner_user_id, endpoint_url, auth_header_name, ciphertext, iv
       FROM (
         SELECT d.id, o.owner_user_id, d.endpoint_url, d.auth_header_name,
                s.ciphertext, s.iv, 1 AS priority, d.created_at
         FROM otlp_destinations d
         JOIN otlp_destination_owners o ON o.destination_id = d.id
         LEFT JOIN encrypted_secrets s
           ON s.key = ('otlp.user.' || o.owner_user_id || '.authorization')
         WHERE o.owner_user_id = ?1 AND d.enabled = 1
         ORDER BY d.updated_at DESC
         LIMIT 1
       )`,
    )
    .bind(userId);
}

/**
 * Parses a raw D1 row returned by `buildTurnOtlpDestinationsStatement`.
 */
export function parseTraceDestRow(value: unknown): TraceDestRow | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const rec = value as Record<string, unknown>;
  const id = typeof rec["id"] === "string" ? rec["id"] : null;
  const endpointUrl = typeof rec["endpoint_url"] === "string" ? rec["endpoint_url"] : null;
  const authHeaderName =
    typeof rec["auth_header_name"] === "string" ? rec["auth_header_name"] : null;
  const ownerUserId =
    rec["owner_user_id"] === null
      ? null
      : typeof rec["owner_user_id"] === "string"
        ? rec["owner_user_id"]
        : undefined;
  const ciphertext =
    rec["ciphertext"] === null
      ? null
      : typeof rec["ciphertext"] === "string"
        ? rec["ciphertext"]
        : undefined;
  const iv =
    rec["iv"] === null
      ? null
      : typeof rec["iv"] === "string"
        ? rec["iv"]
        : undefined;
  if (
    id === null ||
    endpointUrl === null ||
    authHeaderName === null ||
    ownerUserId === undefined ||
    ciphertext === undefined ||
    iv === undefined
  ) {
    return null;
  }
  return {
    id,
    owner_user_id: ownerUserId,
    endpoint_url: endpointUrl,
    auth_header_name: authHeaderName,
    ciphertext,
    iv,
  };
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function msToUnixNano(ms: number): string {
  const safeMs = Number.isFinite(ms) && ms > 0 ? Math.trunc(ms) : Date.now();
  return `${safeMs}000000`;
}

/**
 * Emits a single redacted OTLP turn span concurrently to enabled platform
 * destinations (`owner_user_id IS NULL`, max 3) and the turn owner's single
 * custom destination (`owner_user_id = userId`, max 1). Never throws.
 */
export async function emitTurnTrace(
  db: D1Database,
  env: AppEnv,
  input: TurnTraceInput,
  fetchImpl: typeof fetch = fetch,
  prefetchedRows?: readonly TraceDestRow[],
): Promise<void> {
  try {
    const rows =
      prefetchedRows !== undefined
        ? prefetchedRows
        : (
            (await buildTurnOtlpDestinationsStatement(db, input.userId).all<TraceDestRow>())
              .results ?? []
          );
    if (rows.length === 0) {
      return;
    }

    const encryptionKey = env.CREDENTIAL_ENCRYPTION_KEY ?? "";
    const resolved: OtlpDestinationConfig[] = [];
    for (const row of rows) {
      let authHeaderValue: string | undefined;
      if (row.ciphertext !== null && row.iv !== null && encryptionKey.length > 0) {
        const aadKey =
          row.owner_user_id === null
            ? `otlp.${row.id}.authorization`
            : `otlp.user.${row.owner_user_id}.authorization`;
        try {
          const decrypted = await decryptWithAad(
            { ciphertext: row.ciphertext, iv: row.iv },
            encryptionKey,
            aadKey,
          );
          if (decrypted.trim().length > 0) {
            authHeaderValue = decrypted.trim();
          }
        } catch {
          // Skip broken destination credentials without blocking other targets.
          continue;
        }
      }
      resolved.push({
        id: row.id,
        endpointUrl: row.endpoint_url,
        authHeaderName: row.auth_header_name,
        ...(authHeaderValue !== undefined ? { authHeaderValue } : {}),
      });
    }

    if (resolved.length === 0) {
      return;
    }

    const payload = buildOtlpTracePayload({
      traceId: randomHex(16),
      spanId: randomHex(8),
      name: "prismoar.turn",
      requestId: input.requestId,
      startTimeUnixNano: msToUnixNano(input.startedAtMs),
      endTimeUnixNano: msToUnixNano(input.endedAtMs),
      attributes: {
        "prismoar.thread_id": input.threadId,
        "prismoar.model": input.model,
        "prismoar.credential_source": input.credentialSource,
        "prismoar.finish_reason": input.finishReason,
        "prismoar.status": input.status,
        "prismoar.latency_ms": Math.max(0, Math.round(input.endedAtMs - input.startedAtMs)),
        "gen_ai.usage.input_tokens": Math.max(0, Math.round(input.promptTokens)),
        "gen_ai.usage.output_tokens": Math.max(0, Math.round(input.completionTokens)),
        "gen_ai.usage.total_tokens": Math.max(0, Math.round(input.totalTokens)),
        ...(input.prismRoute !== undefined ? { "prismoar.prism.route": input.prismRoute } : {}),
        ...(input.prismConfidence !== undefined
          ? { "prismoar.prism.confidence_pct": Math.round(input.prismConfidence * 100) }
          : {}),
      },
    });

    await exportToDestinations(resolved, payload, 4, fetchImpl);
  } catch {
    // Observability must never break or delay user responses.
  }
}
