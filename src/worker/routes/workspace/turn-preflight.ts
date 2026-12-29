import { errorEnvelope, type ApiEnvelope } from "../../../shared/api-envelope.js";
import { DOC_INTEL_LIMITS } from "../../../shared/doc-intel.js";
import {
  normalizeReasoningEffortForModel,
  type ReasoningEffort,
} from "../../../shared/reasoning.js";
import {
  asTrimmedString,
  isNullableString,
  parseFiniteNumber,
  parseRecord,
  parseString,
} from "../../../shared/runtime-guards.js";
import { MAX_CONTEXT_LENGTH, MIN_CONTEXT_LENGTH } from "../../compaction.js";
import { readBatchRows } from "../../d1-rows.js";
import type { AppContext } from "../../http-utils.js";
import { moderateInput } from "../../providers/moderation/openai-moderation.js";
import type { AppSettingRow } from "../../settings-store.js";
import {
  buildSavedByokStatement,
  normalizeSessionApiKey,
  parseAppSettingRow,
  parseSavedByokRow,
  resolveAiCredentialsFromSavedRow,
  type ResolvedAiCreds,
} from "./ai-credentials.js";
import { checkHostedModelAllowed } from "./turn-credits.js";

const MAX_ACTIVE_NODE_CONTEXT_CHARS = 500;
const MAX_MODEL_ID_LENGTH = 128;
const MODEL_ID_RE = /^[A-Za-z0-9._:/-]+$/;
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]+/g;
const ATTACHMENT_CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]+/g;

export interface TurnThreadRow {
  readonly id: string;
  readonly title: string;
  readonly title_source: string;
  readonly mode: string;
  readonly active_compaction_id: string | null;
  readonly active_compaction_summary: string | null;
}

export interface TurnPreflightSuccess {
  readonly ok: true;
  readonly thread: TurnThreadRow;
  readonly messageText: string;
  readonly attachmentContext: string;
  readonly activeNodeContext: string;
  readonly creds: ResolvedAiCreds;
  readonly selectedModel: string;
  readonly reasoningEffort?: Exclude<ReasoningEffort, "default"> | undefined;
  readonly contextLength: number;
  readonly policyRows: ReadonlyArray<AppSettingRow>;
}

export type TurnPreflightResult =
  | TurnPreflightSuccess
  | { readonly ok: false; readonly envelope: ApiEnvelope<null> };

function parseTurnThreadRow(value: unknown): TurnThreadRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const title = parseString(rec["title"]);
  const titleSource = parseString(rec["title_source"]);
  const mode = parseString(rec["mode"]);
  const activeCompactionId = rec["active_compaction_id"];
  const activeCompactionSummary = rec["active_compaction_summary"];
  if (
    id === null ||
    title === null ||
    titleSource === null ||
    mode === null ||
    !isNullableString(activeCompactionId) ||
    !isNullableString(activeCompactionSummary)
  ) {
    return null;
  }
  return {
    id,
    title,
    title_source: titleSource,
    mode,
    active_compaction_id: activeCompactionId,
    active_compaction_summary: activeCompactionSummary,
  };
}

function parseModerationPrefRow(value: unknown): { readonly moderation_opt_out: number } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const moderationOptOut = parseFiniteNumber(rec["moderation_opt_out"]);
  if (moderationOptOut === null) return null;
  return { moderation_opt_out: moderationOptOut };
}

/**
 * Executes Wave 1 of POST /api/threads/:id/turn:
 * - Single batched D1 read for thread, moderation preference, saved BYOK, and credit policies
 * - Input validation and optional moderation check
 * - BYOK / hosted AI credential resolution and hosted model allowlist verification
 */
export async function runTurnPreflight(params: {
  readonly c: AppContext;
  readonly db: D1Database;
  readonly requestId: string;
  readonly userId: string;
  readonly threadId: string;
  readonly body: Record<string, unknown> | null;
  readonly now: number;
}): Promise<TurnPreflightResult> {
  const { c, db, requestId, userId, threadId, body, now } = params;
  const sessionKey = normalizeSessionApiKey(c.req.header("X-Sarvam-Key"));
  const hasSessionKey = sessionKey !== null;
  const hasEncryptionKey =
    c.env.CREDENTIAL_ENCRYPTION_KEY !== undefined && c.env.CREDENTIAL_ENCRYPTION_KEY.length > 0;

  // Wave 1: Batch all read-only pre-moderation lookups in a single D1 round-trip.
  const preReadStmts: D1PreparedStatement[] = [
    db
      .prepare(
        `SELECT t.id, t.title, t.title_source, t.mode, t.active_compaction_id,
                c.summary_markdown AS active_compaction_summary
         FROM threads t
         LEFT JOIN compactions c ON c.id = t.active_compaction_id
         WHERE t.id = ?1 AND t.user_id = ?2 AND t.expires_at > ?3
         LIMIT 1`,
      )
      .bind(threadId, userId, now),
    db
      .prepare(`SELECT moderation_opt_out FROM user_preferences WHERE user_id = ?1 LIMIT 1`)
      .bind(userId),
  ];

  let byokBatchIndex = -1;
  let policyBatchIndex = -1;

  if (!hasSessionKey) {
    if (hasEncryptionKey) {
      byokBatchIndex = preReadStmts.length;
      preReadStmts.push(buildSavedByokStatement(db, userId, now));
    }
    policyBatchIndex = preReadStmts.length;
    preReadStmts.push(
      db
        .prepare(`SELECT key, value_json FROM app_settings WHERE key IN (?1, ?2, ?3) LIMIT 3`)
        .bind("credits.daily_limit_inr", "credits.expires_at", "ai.hosted_allowed_models"),
    );
  }

  const preResults = await db.batch(preReadStmts);

  const threadRows = readBatchRows(preResults[0], parseTurnThreadRow);
  const thread = threadRows[0] ?? null;
  if (thread === null) {
    return {
      ok: false,
      envelope: errorEnvelope({
        requestId,
        statusCode: 404,
        responseCode: "THREAD_NOT_FOUND",
        message: "Thread not found.",
        retryable: false,
      }),
    };
  }

  const messageText = asTrimmedString(body?.["message"]);
  if (messageText.length === 0 || messageText.length > 16_000) {
    return {
      ok: false,
      envelope: errorEnvelope({
        requestId,
        statusCode: 400,
        responseCode: "INVALID_MESSAGE",
        message: "Message must be between 1 and 16000 characters.",
        retryable: false,
      }),
    };
  }

  const rawAttachmentContext =
    typeof body?.["attachmentContext"] === "string" ? body["attachmentContext"] : "";
  if (rawAttachmentContext.length > DOC_INTEL_LIMITS.maxAttachmentContextChars) {
    return {
      ok: false,
      envelope: errorEnvelope({
        requestId,
        statusCode: 400,
        responseCode: "INVALID_ATTACHMENT_CONTEXT",
        message: `Attachment context must be at most ${DOC_INTEL_LIMITS.maxAttachmentContextChars} characters.`,
        retryable: false,
      }),
    };
  }
  const attachmentContext = rawAttachmentContext
    .replace(ATTACHMENT_CONTROL_CHARS_RE, " ")
    .trim();

  const rawActiveNodeContext = asTrimmedString(body?.["activeNodeContext"]);
  if (rawActiveNodeContext.length > MAX_ACTIVE_NODE_CONTEXT_CHARS) {
    return {
      ok: false,
      envelope: errorEnvelope({
        requestId,
        statusCode: 400,
        responseCode: "INVALID_ACTIVE_NODE_CONTEXT",
        message: `Active node context must be at most ${MAX_ACTIVE_NODE_CONTEXT_CHARS} characters.`,
        retryable: false,
      }),
    };
  }
  const activeNodeContext = rawActiveNodeContext
    .replace(CONTROL_CHARS_RE, " ")
    .replace(/\s+/g, " ")
    .trim();

  const prefRows = readBatchRows(preResults[1], parseModerationPrefRow);
  const prefs = prefRows[0] ?? null;

  if (
    prefs?.moderation_opt_out !== 1 &&
    c.env.MODERATION_API_KEY !== undefined &&
    c.env.MODERATION_API_KEY.length > 0 &&
    c.env.MODERATION_BASE_URL !== undefined &&
    c.env.MODERATION_BASE_URL.length > 0
  ) {
    const moderationText = [messageText, activeNodeContext, attachmentContext]
      .filter((part) => part.length > 0)
      .join("\n\n");
    const verdict = await moderateInput(
      {
        baseUrl: c.env.MODERATION_BASE_URL,
        apiKey: c.env.MODERATION_API_KEY,
        model: c.env.MODERATION_MODEL_NAME ?? "omni-moderation-latest",
        failMode: c.env.MODERATION_FAIL_MODE === "open" ? "open" : "closed",
      },
      moderationText,
    );
    if (!verdict.allowed) {
      return {
        ok: false,
        envelope: errorEnvelope({
          requestId,
          statusCode: verdict.statusCode,
          responseCode: verdict.responseCode,
          message:
            verdict.responseCode === "INPUT_FLAGGED"
              ? "Input flagged by moderation."
              : "Moderation service unavailable.",
          retryable: verdict.statusCode === 503,
          details: { categories: verdict.flaggedCategories.join(",") },
        }),
      };
    }
  }

  const saved =
    byokBatchIndex >= 0
      ? (readBatchRows(preResults[byokBatchIndex], parseSavedByokRow)[0] ?? null)
      : null;
  const creds = await resolveAiCredentialsFromSavedRow(c.env, userId, sessionKey, saved);

  if (creds === null) {
    return {
      ok: false,
      envelope: errorEnvelope({
        requestId,
        statusCode: 503,
        responseCode: "AI_PROVIDER_UNCONFIGURED",
        message: "No hosted or BYOK API key is configured.",
        retryable: false,
      }),
    };
  }

  const selectedModel = asTrimmedString(body?.["model"]) || creds.preferredModel;
  if (
    selectedModel.length === 0 ||
    selectedModel.length > MAX_MODEL_ID_LENGTH ||
    selectedModel.includes("..") ||
    !MODEL_ID_RE.test(selectedModel)
  ) {
    return {
      ok: false,
      envelope: errorEnvelope({
        requestId,
        statusCode: 400,
        responseCode: "INVALID_MODEL",
        message: "Invalid model identifier.",
        retryable: false,
      }),
    };
  }

  const policyRows =
    policyBatchIndex >= 0 ? readBatchRows(preResults[policyBatchIndex], parseAppSettingRow) : [];

  const modelError = await checkHostedModelAllowed(
    requestId,
    creds,
    selectedModel,
    policyRows,
    now,
  );
  if (modelError !== null) {
    return { ok: false, envelope: modelError };
  }

  const normalizedEffort = normalizeReasoningEffortForModel(
    selectedModel,
    body?.["reasoningEffort"],
  );
  const reasoningEffort = normalizedEffort === "default" ? undefined : normalizedEffort;

  const contextLengthRaw = Number(body?.["contextLength"] ?? "128000");
  const contextLength =
    Number.isFinite(contextLengthRaw) && contextLengthRaw > 0
      ? Math.min(MAX_CONTEXT_LENGTH, Math.max(MIN_CONTEXT_LENGTH, Math.floor(contextLengthRaw)))
      : 128_000;

  return {
    ok: true,
    thread,
    messageText,
    attachmentContext,
    activeNodeContext,
    creds,
    selectedModel,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    contextLength,
    policyRows,
  };
}
