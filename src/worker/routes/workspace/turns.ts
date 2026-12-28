import type { Hono } from "hono";
import { errorEnvelope, okEnvelope, type ApiEnvelope } from "../../../shared/api-envelope.js";
import { utcDateKey } from "../../../shared/format-time.js";
import {
  parseFiniteNumber,
  parseRecord,
  parseString,
} from "../../../shared/runtime-guards.js";
import {
  COMPACTION_PRECHECK_SQL,
  estimateTokens,
  runCompactionIfNeeded,
  shouldCompactOnPromptSend,
} from "../../compaction.js";
import { readBatchRows } from "../../d1-rows.js";
import type { AppEnv } from "../../env.js";
import {
  jsonResponse,
  readBoundedText,
  requireCsrf,
  requireSession,
  setDebugInfo,
  type AppContext,
  type AppVariables,
} from "../../http-utils.js";
import {
  buildActivePromptsStatement,
  parsePromptRows,
  renderPromptTemplate,
  type ActivePromptRow,
} from "../../prompts.js";
import {
  createChatCompletion,
  streamChatCompletion,
  type ChatCompletionInput,
  type ChatCompletionResult,
  type ChatUsage,
  type OpenAiCompatConfig,
} from "../../providers/ai/openai-compat.js";
import { classifyTurnWithPrism, type PrismTurnDecision } from "../../providers/ai/sarvam-prism.js";
import { DEFAULT_TITLE_PROMPT_MD, generateThreadTitle } from "../../titles.js";
import {
  THIRTY_DAYS_MS,
  parseJsonRecord,
  runWithOptionalIdempotency,
  type ResolvedAiCreds,
} from "./ai-credentials.js";
import {
  buildSettleReservationStatements,
  computeActualInr,
  reserveHostedCredits,
  settleOrReleaseOnTurnFailure,
} from "./turn-credits.js";
import { runTurnPreflight } from "./turn-preflight.js";

const ESTIMATED_HOSTED_TURN_INR = 0.5;

function parseActivePromptRow(value: unknown): ActivePromptRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const slug = parseString(rec["slug"]);
  const allowedVarsJson = parseString(rec["allowed_vars_json"]);
  const versionId = parseString(rec["version_id"]);
  const contentMd = parseString(rec["content_md"]);
  if (slug === null || allowedVarsJson === null || versionId === null || contentMd === null) {
    return null;
  }
  return {
    slug,
    allowed_vars_json: allowedVarsJson,
    version_id: versionId,
    content_md: contentMd,
  };
}

function parsePrecheckRow(
  value: unknown,
): { readonly cnt: number; readonly total_tokens: number } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const cnt = parseFiniteNumber(rec["cnt"]);
  const totalTokens = parseFiniteNumber(rec["total_tokens"]);
  if (cnt === null || totalTokens === null) return null;
  return { cnt, total_tokens: totalTokens };
}

function parseRecentMessageRow(
  value: unknown,
): { readonly role: string; readonly content_text: string } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const role = parseString(rec["role"]);
  const contentText = parseString(rec["content_text"]);
  if (role === null || contentText === null) return null;
  return { role, content_text: contentText };
}

function parseThreadTitleRow(
  value: unknown,
): { readonly title: string; readonly title_source: string } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const title = parseString(rec["title"]);
  const titleSource = parseString(rec["title_source"]);
  if (title === null || titleSource === null) return null;
  return { title, title_source: titleSource };
}

function clampNonNegativeTokens(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(0, value) : 0;
}

function recordUpstreamDebugError(
  c: AppContext,
  stage: string,
  model: string,
  credentialSource: ResolvedAiCreds["source"],
  err: unknown,
): void {
  const errorName = err instanceof Error ? err.name : "UnknownError";
  const statusMatch = err instanceof Error ? /\bstatus\s+(\d{3})\b/i.exec(err.message) : null;
  setDebugInfo(c, {
    stage,
    model,
    credentialSource,
    errorName,
    ...(statusMatch?.[1] !== undefined ? { upstreamStatus: Number(statusMatch[1]) } : {}),
  });
}

interface PreparedTurn {
  readonly c: AppContext;
  readonly db: D1Database;
  readonly requestId: string;
  readonly userId: string;
  readonly threadId: string;
  readonly now: number;
  readonly usageDate: string;
  readonly prismBaseUrl: string;
  readonly userMsgId: string;
  readonly assistantMsgId: string;
  readonly reservationId: string | null;
  readonly estimatedInr: number;
  readonly thread: {
    readonly title: string;
    readonly title_source: string;
    readonly mode: string;
    readonly active_compaction_summary: string | null;
  };
  readonly messageText: string;
  readonly activeNodeContext: string;
  readonly creds: ResolvedAiCreds;
  readonly selectedModel: string;
  readonly contextLength: number;
  readonly wave2Results: readonly D1Result<unknown>[];
  readonly promptsBatchIndex: number;
  readonly precheckBatchIndex: number;
  readonly recentBatchIndex: number;
}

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

interface TurnStartPayload {
  readonly requestId: string;
  readonly threadId: string;
  readonly userMessageId: string;
  readonly assistantMessageId: string;
  readonly model: string;
  readonly credentialSource: ResolvedAiCreds["source"];
}

interface TurnCompletionPayload {
  readonly threadId: string;
  readonly title: string;
  readonly titleSource: string;
  readonly userMessageId: string;
  readonly assistantMessage: {
    readonly id: string;
    readonly role: "assistant";
    readonly contentText: string;
    readonly createdAt: number;
  };
  readonly model: string;
  readonly usage: ChatUsage;
  readonly streamUsage: ChatUsage;
  readonly credentialSource: ResolvedAiCreds["source"];
  readonly decision: PrismTurnDecision | null;
}

interface TurnExecutionAdapter<TResult> {
  readonly mode: "stream" | "json";
  readonly signal?: AbortSignal | undefined;
  readonly onStart?: ((payload: TurnStartPayload) => Promise<void>) | undefined;
  readonly runCompletion: (
    config: OpenAiCompatConfig,
    input: ChatCompletionInput,
  ) => Promise<ChatCompletionResult>;
  readonly onComplete: (payload: TurnCompletionPayload) => Promise<TResult> | TResult;
  readonly onError: () => Promise<TResult> | TResult;
}

async function executePreparedTurn<TResult>(
  prepared: PreparedTurn,
  adapter: TurnExecutionAdapter<TResult>,
): Promise<TResult> {
  const {
    c,
    db,
    requestId,
    userId,
    threadId,
    now,
    usageDate,
    prismBaseUrl,
    userMsgId,
    assistantMsgId,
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
  } = prepared;

  let auxiliaryTokensUsed = 0;

  try {
    if (adapter.onStart !== undefined) {
      await adapter.onStart({
        requestId,
        threadId,
        userMessageId: userMsgId,
        assistantMessageId: assistantMsgId,
        model: selectedModel,
        credentialSource: creds.source,
      });
    }

    const promptRows =
      promptsBatchIndex >= 0
        ? readBatchRows(wave2Results[promptsBatchIndex], parseActivePromptRow)
        : [];
    const promptMap = parsePromptRows(promptRows);
    const precheckRows = readBatchRows(wave2Results[precheckBatchIndex], parsePrecheckRow);
    const precheckCount = precheckRows[0]?.cnt ?? 0;
    const precheckTokens = precheckRows[0]?.total_tokens ?? 0;

    let activeCompactionSummary = thread.active_compaction_summary ?? "";
    let recentMessages = readBatchRows(wave2Results[recentBatchIndex], parseRecentMessageRow);

    const compactPrompt = promptMap.get("compaction.summarize") ?? null;
    if (
      compactPrompt !== null &&
      precheckCount >= 4 &&
      shouldCompactOnPromptSend(precheckTokens, contextLength)
    ) {
      const compactionResult = await runCompactionIfNeeded(
        db,
        { baseUrl: creds.baseUrl, apiKey: creds.apiKey, signal: adapter.signal },
        selectedModel,
        contextLength,
        threadId,
        compactPrompt.contentMd,
        now,
        fetch,
        {
          messageCount: precheckCount,
          totalTokens: precheckTokens,
          includeRefreshedMessages: true,
        },
      );
      if (compactionResult.compacted) {
        activeCompactionSummary = compactionResult.summaryMarkdown ?? activeCompactionSummary;
        if (compactionResult.refreshedMessages !== undefined) {
          recentMessages = compactionResult.refreshedMessages;
        }
      }
      auxiliaryTokensUsed += clampNonNegativeTokens(compactionResult.usage?.totalTokens);
    }

    const systemPromptRec =
      promptMap.get(`mode.${thread.mode}`) ?? promptMap.get("chat.system") ?? null;
    const systemPrompt =
      systemPromptRec !== null
        ? renderPromptTemplate(
            systemPromptRec.contentMd,
            {
              active_node_context: activeNodeContext,
              compaction_summary: activeCompactionSummary,
            },
            systemPromptRec.allowedVars,
          )
        : "You are a concise technical mentor.";

    const completionPromise = adapter.runCompletion(
      { baseUrl: creds.baseUrl, apiKey: creds.apiKey, signal: adapter.signal },
      {
        model: selectedModel,
        messages: [
          { role: "system", content: systemPrompt },
          ...recentMessages.map((m) => ({
            role: (m.role === "assistant" ? "assistant" : "user") as "user" | "assistant",
            content: m.content_text,
          })),
        ],
      },
    );

    const titlePrompt = promptMap.get("title.generate") ?? null;
    const titlePromise =
      thread.title_source === "pending"
        ? generateThreadTitle(
            {
              baseUrl: creds.baseUrl,
              apiKey: creds.apiKey,
              model: selectedModel,
              signal: adapter.signal,
            },
            messageText,
            titlePrompt?.contentMd ?? DEFAULT_TITLE_PROMPT_MD,
          )
        : null;

    const prismPromise =
      prismBaseUrl.length > 0 && precheckCount >= 2 && thread.title_source !== "pending"
        ? classifyTurnWithPrism(
            { baseUrl: prismBaseUrl, apiKey: creds.apiKey, signal: adapter.signal },
            {
              topicTitle: thread.title,
              activeNodeContext,
              message: messageText,
            },
          )
        : null;

    const [completionSettled, titleSettled, prismSettled] = await Promise.allSettled([
      completionPromise,
      titlePromise ?? Promise.resolve(null),
      prismPromise ?? Promise.resolve(null),
    ]);

    if (prismSettled.status === "fulfilled" && prismSettled.value !== null) {
      auxiliaryTokensUsed += clampNonNegativeTokens(prismSettled.value.usage.inputTokens);
      auxiliaryTokensUsed += clampNonNegativeTokens(prismSettled.value.usage.outputTokens);
    }
    if (titleSettled.status === "fulfilled" && titleSettled.value !== null) {
      auxiliaryTokensUsed += clampNonNegativeTokens(titleSettled.value.usage?.totalTokens);
    }

    if (completionSettled.status === "rejected") {
      throw completionSettled.reason;
    }
    const completion = completionSettled.value;

    let decision: PrismTurnDecision | null = null;
    if (prismSettled.status === "fulfilled" && prismSettled.value !== null) {
      const p = prismSettled.value;
      decision = {
        model: p.model,
        route: p.route,
        confidence: p.confidence,
        probabilities: p.probabilities,
        offTopicProb: p.offTopicProb,
      };
    } else if (prismSettled.status === "rejected") {
      const pErr = prismSettled.reason;
      setDebugInfo(c, {
        prismFallback: true,
        prismErrorName: pErr instanceof Error ? pErr.name : "UnknownError",
      });
    }

    let updatedTitle = thread.title;
    let updatedTitleSource = thread.title_source;
    let attemptedAutoTitle = false;
    if (titleSettled.status === "fulfilled" && titleSettled.value !== null) {
      updatedTitle = titleSettled.value.title;
      updatedTitleSource = titleSettled.value.source;
      attemptedAutoTitle = true;
      if (updatedTitleSource === "fallback") {
        setDebugInfo(c, { titleFallback: true, model: selectedModel });
      }
    }

    const endNow = Date.now();
    const estCompletionTokens =
      completion.usage.completionTokens || estimateTokens(completion.content);
    const estTotalTokens =
      completion.usage.totalTokens > 0
        ? completion.usage.totalTokens
        : precheckTokens + estCompletionTokens;

    const batchStmts: D1PreparedStatement[] = [
      db
        .prepare(
          `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
           VALUES (?1, ?2, 'assistant', ?3, ?4, ?5)`,
        )
        .bind(assistantMsgId, threadId, completion.content, estCompletionTokens, endNow),
      db
        .prepare(
          `UPDATE threads
           SET last_activity_at = ?1, expires_at = ?2
           WHERE id = ?3 AND user_id = ?4 AND expires_at > ?1`,
        )
        .bind(endNow, endNow + THIRTY_DAYS_MS, threadId, userId),
    ];

    let titleReadStmtIndex = -1;
    if (attemptedAutoTitle) {
      batchStmts.push(
        db
          .prepare(
            `UPDATE threads
             SET title = ?1, title_source = ?2
             WHERE id = ?3 AND title_source = 'pending'`,
          )
          .bind(updatedTitle, updatedTitleSource, threadId),
      );
      titleReadStmtIndex = batchStmts.length;
      batchStmts.push(
        db
          .prepare(`SELECT title, title_source FROM threads WHERE id = ?1 LIMIT 1`)
          .bind(threadId),
      );
    }

    if (reservationId !== null) {
      const mainTokens =
        adapter.mode === "stream"
          ? estTotalTokens
          : clampNonNegativeTokens(completion.usage.totalTokens);
      const actualInr = computeActualInr(mainTokens + auxiliaryTokensUsed);
      batchStmts.push(
        ...buildSettleReservationStatements(db, {
          userId,
          usageDate,
          reservationId,
          estimatedInr,
          actualInr,
          nowMs: endNow,
        }),
      );
    }

    const batchResults = await db.batch(batchStmts);
    if (titleReadStmtIndex >= 0) {
      const latestThread = readBatchRows(batchResults[titleReadStmtIndex], parseThreadTitleRow)[0];
      if (latestThread !== undefined) {
        updatedTitle = latestThread.title;
        updatedTitleSource = latestThread.title_source;
      }
    }

    return await adapter.onComplete({
      threadId,
      title: updatedTitle,
      titleSource: updatedTitleSource,
      userMessageId: userMsgId,
      assistantMessage: {
        id: assistantMsgId,
        role: "assistant",
        contentText: completion.content,
        createdAt: endNow,
      },
      model: completion.model,
      usage: completion.usage,
      streamUsage: {
        promptTokens: completion.usage.promptTokens,
        completionTokens: estCompletionTokens,
        totalTokens: estTotalTokens,
      },
      credentialSource: creds.source,
      decision,
    });
  } catch (err: unknown) {
    recordUpstreamDebugError(c, "turn_upstream", selectedModel, creds.source, err);
    if (reservationId !== null) {
      await settleOrReleaseOnTurnFailure(db, {
        userId,
        usageDate,
        reservationId,
        estimatedInr,
        auxiliaryTokensUsed,
      });
    }
    return await adapter.onError();
  }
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
