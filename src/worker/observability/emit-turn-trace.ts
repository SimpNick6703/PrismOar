import {
  DEFAULT_PLATFORM_OTLP_FIELDS,
  DEFAULT_USER_OTLP_FIELDS,
  parseOtlpExportFields,
  type OtlpExportFields,
} from "../../shared/otlp-config.js";
import { decryptWithAad } from "../crypto.js";
import type { AppEnv } from "../env.js";
import { buildOtlpTracePayload, exportToDestinations, type OtlpDestinationConfig } from "./otlp-exporter.js";

const MAX_OTLP_CONTENT_CHARS = 16_000;
const MAX_OTLP_SYSTEM_PROMPT_CHARS = 8_000;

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
  readonly reasoningEffort?: string | undefined;
  readonly estimatedCostInr?: number | undefined;
  readonly prismRoute?: string | undefined;
  readonly prismConfidence?: number | undefined;
  readonly systemPrompt?: string | undefined;
  readonly userMessage?: string | undefined;
  readonly assistantMessage?: string | undefined;
}

export interface TraceDestRow {
  readonly id: string;
  readonly owner_user_id: string | null;
  readonly endpoint_url: string;
  readonly auth_header_name: string;
  readonly ciphertext: string | null;
  readonly iv: string | null;
  readonly fields_json: string | null;
}

/**
 * Builds the single D1 prepared statement fetching enabled platform OTLP
 * destinations (`owner_user_id IS NULL`, max 3, skipped when user opted out)
 * plus the turn owner's single custom destination (`owner_user_id = userId`, max 1),
 * along with per-scope field selection JSON from `user_otlp_preferences`.
 */
export function buildTurnOtlpDestinationsStatement(
  db: D1Database,
  userId: string,
): D1PreparedStatement {
  return db
    .prepare(
      `SELECT id, owner_user_id, endpoint_url, auth_header_name, ciphertext, iv, fields_json
       FROM (
         SELECT d.id, NULL AS owner_user_id, d.endpoint_url, d.auth_header_name,
                s.ciphertext, s.iv,
                COALESCE(p.platform_fields_json, '{"model":true,"tokens":true,"routing":true,"content":true}') AS fields_json,
                0 AS priority, d.created_at
         FROM otlp_destinations d
         LEFT JOIN otlp_destination_owners o ON o.destination_id = d.id
         LEFT JOIN encrypted_secrets s ON s.key = ('otlp.' || d.id || '.authorization')
         LEFT JOIN user_otlp_preferences p ON p.user_id = ?1
         WHERE o.owner_user_id IS NULL AND d.enabled = 1
           AND COALESCE(p.platform_otlp_opt_out, 0) = 0
         ORDER BY d.created_at ASC
         LIMIT 3
       )
       UNION ALL
       SELECT id, owner_user_id, endpoint_url, auth_header_name, ciphertext, iv, fields_json
       FROM (
         SELECT d.id, o.owner_user_id, d.endpoint_url, d.auth_header_name,
                s.ciphertext, s.iv,
                COALESCE(p.user_fields_json, '{"model":true,"tokens":true,"routing":true,"content":true}') AS fields_json,
                1 AS priority, d.created_at
         FROM otlp_destinations d
         JOIN otlp_destination_owners o ON o.destination_id = d.id
         LEFT JOIN encrypted_secrets s
           ON s.key = ('otlp.user.' || o.owner_user_id || '.authorization')
         LEFT JOIN user_otlp_preferences p ON p.user_id = ?1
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
  const fieldsJson =
    rec["fields_json"] === null || rec["fields_json"] === undefined
      ? null
      : typeof rec["fields_json"] === "string"
        ? rec["fields_json"]
        : null;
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
    fields_json: fieldsJson,
  };
}

function buildTurnSpanAttributes(
  input: TurnTraceInput,
  fields: OtlpExportFields,
  isPlatform: boolean,
): Record<string, unknown> {
  const attrs: Record<string, unknown> = {
    "prismoar.thread_id": input.threadId,
    "prismoar.credential_source": input.credentialSource,
    "prismoar.finish_reason": input.finishReason,
    "prismoar.status": input.status,
    "prismoar.latency_ms": Math.max(0, Math.round(input.endedAtMs - input.startedAtMs)),
    "gen_ai.operation.name": "chat",
    "langfuse.observation.type": "generation",
    "gen_ai.conversation.id": input.threadId,
    "session.id": input.threadId,
    "langfuse.session.id": input.threadId,
    "user.id": input.userId,
    "langfuse.user.id": input.userId,
  };
  if (fields.model) {
    attrs["prismoar.model"] = input.model;
    attrs["gen_ai.request.model"] = input.model;
    attrs["gen_ai.response.model"] = input.model;
    attrs["langfuse.observation.model.name"] = input.model;
    if (input.reasoningEffort !== undefined) {
      attrs["prismoar.reasoning_effort"] = input.reasoningEffort;
    }
  }
  if (fields.tokens) {
    attrs["gen_ai.usage.input_tokens"] = Math.max(0, Math.round(input.promptTokens));
    attrs["gen_ai.usage.output_tokens"] = Math.max(0, Math.round(input.completionTokens));
    attrs["gen_ai.usage.total_tokens"] = Math.max(0, Math.round(input.totalTokens));
    if (input.estimatedCostInr !== undefined && Number.isFinite(input.estimatedCostInr)) {
      attrs["prismoar.estimated_cost_inr"] = input.estimatedCostInr.toFixed(4);
    }
  }
  if (fields.routing) {
    if (input.prismRoute !== undefined) {
      attrs["prismoar.prism.route"] = input.prismRoute;
    }
    if (input.prismConfidence !== undefined) {
      attrs["prismoar.prism.confidence_pct"] = Math.round(input.prismConfidence * 100);
    }
  }
  if (fields.content) {
    const inputMessages: Array<{ readonly role: "system" | "user"; readonly content: string }> = [];
    if (isPlatform && input.systemPrompt !== undefined && input.systemPrompt.length > 0) {
      inputMessages.push({
        role: "system",
        content: input.systemPrompt.slice(0, MAX_OTLP_SYSTEM_PROMPT_CHARS),
      });
    }
    if (input.userMessage !== undefined) {
      const boundedPrompt = input.userMessage.slice(0, MAX_OTLP_CONTENT_CHARS);
      inputMessages.push({ role: "user", content: boundedPrompt });
      if (isPlatform && inputMessages.length > 1) {
        attrs["langfuse.observation.input"] = JSON.stringify(inputMessages);
      } else {
        attrs["langfuse.observation.input"] = boundedPrompt;
      }
    } else if (inputMessages.length > 0) {
      attrs["langfuse.observation.input"] = JSON.stringify(inputMessages);
    }
    if (inputMessages.length > 0) {
      attrs["gen_ai.input.messages"] = JSON.stringify(inputMessages);
    }
    if (input.assistantMessage !== undefined) {
      const boundedReply = input.assistantMessage.slice(0, MAX_OTLP_CONTENT_CHARS);
      attrs["gen_ai.output.messages"] = JSON.stringify([
        { role: "assistant", content: boundedReply },
      ]);
      attrs["langfuse.observation.output"] = boundedReply;
    }
  }
  return attrs;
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
    const platformDests: OtlpDestinationConfig[] = [];
    const userDests: OtlpDestinationConfig[] = [];
    let platformFields: OtlpExportFields = DEFAULT_PLATFORM_OTLP_FIELDS;
    let userFields: OtlpExportFields = DEFAULT_USER_OTLP_FIELDS;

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
      const config: OtlpDestinationConfig = {
        id: row.id,
        endpointUrl: row.endpoint_url,
        authHeaderName: row.auth_header_name,
        ...(authHeaderValue !== undefined ? { authHeaderValue } : {}),
      };
      if (row.owner_user_id === null) {
        platformFields = parseOtlpExportFields(row.fields_json, DEFAULT_PLATFORM_OTLP_FIELDS);
        platformDests.push(config);
      } else {
        userFields = parseOtlpExportFields(row.fields_json, DEFAULT_USER_OTLP_FIELDS);
        userDests.push(config);
      }
    }

    if (platformDests.length === 0 && userDests.length === 0) {
      return;
    }

    const traceId = randomHex(16);
    const startTimeUnixNano = msToUnixNano(input.startedAtMs);
    const endTimeUnixNano = msToUnixNano(input.endedAtMs);
    const tasks: Promise<unknown>[] = [];

    if (platformDests.length > 0) {
      const payload = buildOtlpTracePayload({
        traceId,
        spanId: randomHex(8),
        name: "prismoar.turn",
        requestId: input.requestId,
        startTimeUnixNano,
        endTimeUnixNano,
        attributes: buildTurnSpanAttributes(input, platformFields, true),
      });
      tasks.push(exportToDestinations(platformDests, payload, 3, fetchImpl));
    }

    if (userDests.length > 0) {
      const payload = buildOtlpTracePayload({
        traceId,
        spanId: randomHex(8),
        name: "prismoar.turn",
        requestId: input.requestId,
        startTimeUnixNano,
        endTimeUnixNano,
        attributes: buildTurnSpanAttributes(input, userFields, false),
      });
      tasks.push(exportToDestinations(userDests, payload, 1, fetchImpl));
    }

    await Promise.allSettled(tasks);
  } catch {
    // Observability must never break or delay user responses.
  }
}
