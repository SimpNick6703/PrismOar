import type { Hono } from "hono";
import { errorEnvelope, okEnvelope, type ApiEnvelope } from "../../../shared/api-envelope.js";
import { utcDateKey } from "../../../shared/format-time.js";
import { COMPACTION_PRECHECK_SQL, estimateTokens } from "../../compaction.js";
import type { AppEnv } from "../../env.js";
import {
  jsonResponse,
  readBoundedText,
  requireCsrf,
  requireSession,
  type AppContext,
  type AppVariables,
} from "../../http-utils.js";
import { buildActivePromptsStatement } from "../../prompts.js";
import { createChatCompletion, streamChatCompletion } from "../../providers/ai/openai-compat.js";
import { parseJsonRecord, runWithOptionalIdempotency } from "./ai-credentials.js";
import { reserveHostedCredits } from "./turn-credits.js";
import {
  executePreparedTurn,
  persistStreamFailureLog,
  recordUpstreamDebugError,
  type PreparedTurn,
} from "./turn-pipeline.js";
import { runTurnPreflight } from "./turn-preflight.js";

const ESTIMATED_HOSTED_TURN_INR = 0.5;

type PrepareTurnResult =
  | { readonly ok: true; readonly prepared: PreparedTurn }
  | { readonly ok: false; readonly envelope: ApiEnvelope<unknown> };

async function prepareTurnExecution(params: {
  readonly c: AppContext;
  readonly db: D1Database;
  readonly requestId: string;
  readonly userId: string;
  readonly threadId: string;
  readonly body: Record<string, unknown> | null;
  readonly reservationStage: string;
}): Promise<PrepareTurnResult> {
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
    activeNodeContext,
    creds,
    selectedModel,
    contextLength,
    policyRows,
  } = preflight;

  const estimatedInr = ESTIMATED_HOSTED_TURN_INR;
  let reservationId: string | null = null;
  if (creds.source === "hosted") {
    const reserveRes = await reserveHostedCredits(
      db,
      requestId,
      userId,
      usageDate,
      estimatedInr,
      policyRows,
      now,
    );
    if (!reserveRes.ok) {
      return { ok: false, envelope: reserveRes.envelope };
    }
    reservationId = reserveRes.reservationId;
  }

  // Wave 2: Record hosted credit reservation (if hosted), persist user message,
  // load needed active prompts, run compaction aggregate pre-check, and fetch recent window.
  const userMsgId = `msg_${crypto.randomUUID()}`;
  const promptSlugs = [`mode.${thread.mode}`, "chat.system", "compaction.summarize"];
  if (thread.title_source === "pending") {
    promptSlugs.push("title.generate");
  }
  const promptsStmt = buildActivePromptsStatement(db, promptSlugs);

  const wave2Stmts: D1PreparedStatement[] = [];
  if (reservationId !== null) {
    wave2Stmts.push(
      db
        .prepare(
          `INSERT INTO credit_reservations (id, user_id, usage_date, estimated_inr, status, expires_at, created_at)
           VALUES (?1, ?2, ?3, ?4, 'reserved', ?5, ?6)`,
        )
        .bind(reservationId, userId, usageDate, estimatedInr, now + 120_000, now),
    );
  }
  wave2Stmts.push(
    db
      .prepare(
        `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
         VALUES (?1, ?2, 'user', ?3, ?4, ?5)`,
      )
      .bind(userMsgId, threadId, messageText, estimateTokens(messageText), now),
  );
  const promptsBatchIndex = promptsStmt !== null ? wave2Stmts.length : -1;
  if (promptsStmt !== null) {
    wave2Stmts.push(promptsStmt);
  }
  const precheckBatchIndex = wave2Stmts.length;
  wave2Stmts.push(db.prepare(COMPACTION_PRECHECK_SQL).bind(threadId));
  const recentBatchIndex = wave2Stmts.length;
  wave2Stmts.push(
    db
      .prepare(
        `SELECT role, content_text FROM messages
         WHERE thread_id = ?1 AND compaction_id IS NULL
         ORDER BY created_at ASC, id ASC LIMIT 40`,
      )
      .bind(threadId),
  );

  let wave2Results: D1Result<unknown>[];
  try {
    wave2Results = await db.batch(wave2Stmts);
  } catch (err: unknown) {
    recordUpstreamDebugError(c, reservationStage, selectedModel, creds.source, err);
    if (reservationId !== null) {
      await db
        .prepare(
          `UPDATE credit_balances
           SET reserved_inr = ROUND(MAX(0, reserved_inr - ?1), 4), updated_at = ?2
           WHERE user_id = ?3 AND usage_date = ?4`,
        )
        .bind(estimatedInr, Date.now(), userId, usageDate)
        .run();
    }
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
      activeNodeContext,
      creds,
      selectedModel,
      contextLength,
      wave2Results,
      promptsBatchIndex,
      precheckBatchIndex,
      recentBatchIndex,
    },
  };
}

/**
 * Registers the workspace POST /api/threads/:id/turn route.
 */
export function registerWorkspaceTurnRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: AppVariables }>,
): void {
  app.post("/api/threads/:id/turn", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    const threadId = c.req.param("id") ?? "";
    const bounded = await readBoundedText(c, 64 * 1024);
    if (!bounded.ok) {
      return bounded.response;
    }
    const rawText = bounded.text;
    const body = parseJsonRecord(rawText);
    const hasIdempotencyKey = (c.req.header("Idempotency-Key") ?? "").trim().length > 0;
    const wantsStream =
      !hasIdempotencyKey &&
      ((c.req.header("Accept") ?? "").includes("text/event-stream") || body?.["stream"] === true);

    if (wantsStream) {
      const prep = await prepareTurnExecution({
        c,
        db: auth.db,
        requestId,
        userId: auth.session.userId,
        threadId,
        body,
        reservationStage: "turn_stream_reservation",
      });
      if (!prep.ok) {
        return jsonResponse(requestId, prep.envelope);
      }

      const encoder = new TextEncoder();
      const streamAbort = new AbortController();
      let writerClosed = false;
      const abortStream = (): void => {
        if (!streamAbort.signal.aborted) {
          streamAbort.abort();
        }
      };

      const reqSignal = c.req.raw.signal;
      if (reqSignal.aborted) {
        abortStream();
      } else {
        reqSignal.addEventListener("abort", abortStream, { once: true });
      }

      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>({
        cancel() {
          writerClosed = true;
          abortStream();
        },
      });
      const writer = writable.getWriter();

      const emit = async (event: string, data: unknown): Promise<void> => {
        if (writerClosed || streamAbort.signal.aborted) {
          return;
        }
        try {
          await writer.write(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          writerClosed = true;
          abortStream();
        }
      };
      const closeWriter = async (): Promise<void> => {
        if (writerClosed) {
          return;
        }
        writerClosed = true;
        try {
          await writer.close();
        } catch {
          // Ignore close errors if client already disconnected.
        }
      };

      const runStream = async (): Promise<void> => {
        try {
          await executePreparedTurn(prep.prepared, {
            mode: "stream",
            signal: streamAbort.signal,
            onStart: async (startPayload) => {
              await emit("start", startPayload);
            },
            runCompletion: (config, input) =>
              streamChatCompletion(config, input, async (deltaText) => {
                await emit("delta", { text: deltaText });
              }),
            onComplete: async (payload) => {
              await emit("done", {
                requestId,
                threadId: payload.threadId,
                title: payload.title,
                titleSource: payload.titleSource,
                userMessageId: payload.userMessageId,
                assistantMessage: payload.assistantMessage,
                model: payload.model,
                usage: payload.streamUsage,
                credentialSource: payload.credentialSource,
                decision: payload.decision,
              });
            },
            onError: async () => {
              await emit("error", {
                requestId,
                responseCode: "TURN_UPSTREAM_FAILED",
                message: "Could not generate a response.",
                retryable: true,
              });
              await persistStreamFailureLog(auth.db, {
                c,
                requestId,
                startedAt: prep.prepared.now,
                statusCode: 502,
                responseCode: "TURN_UPSTREAM_FAILED",
              });
            },
          });
        } finally {
          reqSignal.removeEventListener("abort", abortStream);
          await closeWriter();
        }
      };

      const streamTask = runStream();
      try {
        c.executionCtx.waitUntil(streamTask);
      } catch {
        void streamTask;
      }

      return new Response(readable, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Accel-Buffering": "no",
          "X-Content-Type-Options": "nosniff",
          "X-Request-Id": requestId,
        },
      });
    }

    return runWithOptionalIdempotency(
      c,
      auth.db,
      auth.session.userId,
      `thread.turn:${threadId}`,
      rawText,
      async (): Promise<ApiEnvelope<unknown>> => {
        const prep = await prepareTurnExecution({
          c,
          db: auth.db,
          requestId,
          userId: auth.session.userId,
          threadId,
          body,
          reservationStage: "turn_upstream",
        });
        if (!prep.ok) {
          return prep.envelope;
        }

        return executePreparedTurn<ApiEnvelope<unknown>>(prep.prepared, {
          mode: "json",
          runCompletion: createChatCompletion,
          onComplete: (payload) =>
            okEnvelope({
              requestId,
              data: {
                threadId: payload.threadId,
                title: payload.title,
                titleSource: payload.titleSource,
                userMessageId: payload.userMessageId,
                assistantMessage: payload.assistantMessage,
                model: payload.model,
                usage: payload.usage,
                credentialSource: payload.credentialSource,
                decision: payload.decision,
              },
              message: "Turn completed.",
            }),
          onError: () =>
            errorEnvelope({
              requestId,
              statusCode: 502,
              responseCode: "TURN_UPSTREAM_FAILED",
              message: "Could not generate a response.",
              retryable: true,
            }),
        });
      },
    );
  });
}
