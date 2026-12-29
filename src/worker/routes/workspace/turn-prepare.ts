import { errorEnvelope, type ApiEnvelope } from "../../../shared/api-envelope.js";
import { utcDateKey } from "../../../shared/format-time.js";
import { COMPACTION_PRECHECK_SQL, estimateTokens } from "../../compaction.js";
import { evaluateCreditPolicy } from "../../credits.js";
import type { AppContext } from "../../http-utils.js";
import { buildTurnOtlpDestinationsStatement } from "../../observability/emit-turn-trace.js";
import { buildActivePromptsStatement } from "../../prompts.js";
import { buildRecentUncompactedMessagesStatement } from "../../recent-messages.js";
import { parseCreditPolicyRows } from "../../settings-store.js";
import { buildReserveHostedCreditsStatements } from "./turn-credits.js";
import { recordUpstreamDebugError, type PreparedTurn } from "./turn-pipeline.js";
import { runTurnPreflight } from "./turn-preflight.js";

const ESTIMATED_HOSTED_TURN_INR = 0.5;

export interface PrepareTurnParams {
  readonly c: AppContext;
  readonly db: D1Database;
  readonly requestId: string;
  readonly userId: string;
  readonly threadId: string;
  readonly body: Record<string, unknown> | null;
  readonly reservationStage: string;
}

export type PrepareTurnResult =
  | { readonly ok: true; readonly prepared: PreparedTurn }
  | { readonly ok: false; readonly envelope: ApiEnvelope<unknown> };

/**
 * Runs Wave 1 preflight and Wave 2 atomic D1 batch (hosted credit reservation if needed,
 * user message insert, active prompt load, compaction pre-check, and recent-window fetch).
 */
export async function prepareTurnExecution(
  params: PrepareTurnParams,
): Promise<PrepareTurnResult> {
  const { c, db, requestId, userId, threadId, body, reservationStage } = params;
  const now = Date.now();
  const usageDate = utcDateKey(now);

  const preflight = await runTurnPreflight({
    c,
    db,
    requestId,
    userId,
    threadId,
    body,
    now,
  });
  if (!preflight.ok) {
    return { ok: false, envelope: preflight.envelope };
  }
  const {
    thread,
    messageText,
    attachmentContext,
    activeNodeContext,
    creds,
    selectedModel,
    reasoningEffort,
    contextLength,
    policyRows,
  } = preflight;

  const estimatedInr = ESTIMATED_HOSTED_TURN_INR;
  let reservationId: string | null = null;
  let dailyLimitInr = 0;
  if (creds.source === "hosted") {
    const policy = parseCreditPolicyRows(policyRows, now);
    const policyCheck = evaluateCreditPolicy(policy);
    if (!policyCheck.allowed) {
      return {
        ok: false,
        envelope: errorEnvelope({
          requestId,
          statusCode: 402,
          responseCode: policyCheck.responseCode ?? "HOSTED_CREDITS_DISABLED",
          message: "Hosted credits unavailable.",
          retryable: false,
        }),
      };
    }
    dailyLimitInr = policy.dailyLimitInr;
    reservationId = `res_${crypto.randomUUID()}`;
  }

  // Wave 2: Atomically reserve hosted credits (if hosted), persist user message
  // (guarded by reservation existence on hosted turns), load needed active prompts,
  // run compaction aggregate pre-check, and fetch bounded recent window.
  const userMsgId = `msg_${crypto.randomUUID()}`;
  const promptSlugs = [`mode.${thread.mode}`, "chat.system", "compaction.summarize"];
  if (thread.title_source === "pending") {
    promptSlugs.push("title.generate");
  }
  const promptsStmt = buildActivePromptsStatement(db, promptSlugs);

  const wave2Stmts: D1PreparedStatement[] = [];
  let reservationInsertBatchIndex = -1;
  if (reservationId !== null) {
    reservationInsertBatchIndex = wave2Stmts.length + 1;
    wave2Stmts.push(
      ...buildReserveHostedCreditsStatements(db, {
        userId,
        usageDate,
        reservationId,
        estimatedInr,
        dailyLimitInr,
        expiresAtMs: now + 120_000,
        nowMs: now,
      }),
    );
    wave2Stmts.push(
      db
        .prepare(
          `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
           SELECT ?1, ?2, 'user', ?3, ?4, ?5
           WHERE EXISTS (
             SELECT 1 FROM credit_reservations
             WHERE id = ?6 AND status = 'reserved'
           )`,
        )
        .bind(userMsgId, threadId, messageText, estimateTokens(messageText), now, reservationId),
    );
  } else {
    wave2Stmts.push(
      db
        .prepare(
          `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
           VALUES (?1, ?2, 'user', ?3, ?4, ?5)`,
        )
        .bind(userMsgId, threadId, messageText, estimateTokens(messageText), now),
    );
  }
  const promptsBatchIndex = promptsStmt !== null ? wave2Stmts.length : -1;
  if (promptsStmt !== null) {
    wave2Stmts.push(promptsStmt);
  }
  const precheckBatchIndex = wave2Stmts.length;
  wave2Stmts.push(db.prepare(COMPACTION_PRECHECK_SQL).bind(threadId));
  const recentBatchIndex = wave2Stmts.length;
  wave2Stmts.push(buildRecentUncompactedMessagesStatement(db, threadId));
  const otlpBatchIndex = wave2Stmts.length;
  wave2Stmts.push(buildTurnOtlpDestinationsStatement(db, userId));

  let wave2Results: D1Result<unknown>[];
  try {
    wave2Results = await db.batch(wave2Stmts);
  } catch (err: unknown) {
    recordUpstreamDebugError(c, reservationStage, selectedModel, creds.source, err);
    if (reservationId !== null) {
      return {
        ok: false,
        envelope: errorEnvelope({
          requestId,
          statusCode: 500,
          responseCode: "CREDIT_RESERVATION_FAILED",
          message: "Could not reserve hosted credits.",
          retryable: true,
        }),
      };
    }
    return {
      ok: false,
      envelope: errorEnvelope({
        requestId,
        statusCode: 500,
        responseCode: "TURN_PREPARATION_FAILED",
        message: "Could not prepare turn execution.",
        retryable: true,
      }),
    };
  }

  if (
    reservationInsertBatchIndex >= 0 &&
    (wave2Results[reservationInsertBatchIndex]?.meta.changes ?? 0) !== 1
  ) {
    return {
      ok: false,
      envelope: errorEnvelope({
        requestId,
        statusCode: 429,
        responseCode: "DAILY_CREDIT_LIMIT_REACHED",
        message: "Daily hosted credit limit reached.",
        retryable: false,
      }),
    };
  }

  return {
    ok: true,
    prepared: {
      c,
      db,
      requestId,
      userId,
      threadId,
      now,
      usageDate,
      prismBaseUrl: c.env.PRISM_BASE_URL?.trim() ?? "",
      userMsgId,
      assistantMsgId: `msg_${crypto.randomUUID()}`,
      reservationId,
      estimatedInr,
      thread,
      messageText,
      attachmentContext,
      activeNodeContext,
      creds,
      selectedModel,
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      contextLength,
      wave2Results,
      promptsBatchIndex,
      precheckBatchIndex,
      recentBatchIndex,
      otlpBatchIndex,
    },
  };
}
