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
import { createChatCompletion, streamChatCompletion } from "../../providers/ai/openai-compat.js";
import { classifyTurnWithPrism, type PrismTurnDecision } from "../../providers/ai/sarvam-prism.js";
import { DEFAULT_TITLE_PROMPT_MD, generateThreadTitle } from "../../titles.js";
import {
  THIRTY_DAYS_MS,
  parseJsonRecord,
  runWithOptionalIdempotency,
} from "./ai-credentials.js";
import {
  buildSettleReservationStatements,
  computeActualInr,
  reserveHostedCredits,
  settleOrReleaseOnTurnFailure,
} from "./turn-credits.js";
import { runTurnPreflight } from "./turn-preflight.js";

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

function parsePrecheckRow(value: unknown): { readonly cnt: number; readonly total_tokens: number } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const cnt = parseFiniteNumber(rec["cnt"]);
  const totalTokens = parseFiniteNumber(rec["total_tokens"]);
  if (cnt === null || totalTokens === null) return null;
  return { cnt, total_tokens: totalTokens };
}

function parseRecentMessageRow(value: unknown): { readonly role: string; readonly content_text: string } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const role = parseString(rec["role"]);
  const contentText = parseString(rec["content_text"]);
  if (role === null || contentText === null) return null;
  return { role, content_text: contentText };
}

function clampNonNegativeTokens(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(0, value) : 0;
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
      const now = Date.now();
      const usageDate = utcDateKey(now);
      const preflight = await runTurnPreflight({
        c,
        db: auth.db,
        requestId,
        userId: auth.session.userId,
        threadId,
        body,
        now,
      });
      if (!preflight.ok) {
        return jsonResponse(requestId, preflight.envelope);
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

      const estimatedInr = 0.5;
      let reservationId: string | null = null;
      if (creds.source === "hosted") {
        const reserveRes = await reserveHostedCredits(
          auth.db,
          requestId,
          auth.session.userId,
          usageDate,
          estimatedInr,
          policyRows,
          now,
        );
        if (!reserveRes.ok) {
          return jsonResponse(requestId, reserveRes.envelope);
        }
        reservationId = reserveRes.reservationId;
      }

      const userMsgId = `msg_${crypto.randomUUID()}`;
      const promptSlugs = [`mode.${thread.mode}`, "chat.system", "compaction.summarize"];
      if (thread.title_source === "pending") {
        promptSlugs.push("title.generate");
      }
      const promptsStmt = buildActivePromptsStatement(auth.db, promptSlugs);

      const wave2Stmts: D1PreparedStatement[] = [];
      if (reservationId !== null) {
        wave2Stmts.push(
          auth.db
            .prepare(
              `INSERT INTO credit_reservations (id, user_id, usage_date, estimated_inr, status, expires_at, created_at)
               VALUES (?1, ?2, ?3, ?4, 'reserved', ?5, ?6)`,
            )
            .bind(reservationId, auth.session.userId, usageDate, estimatedInr, now + 120_000, now),
        );
      }
      wave2Stmts.push(
        auth.db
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
      wave2Stmts.push(auth.db.prepare(COMPACTION_PRECHECK_SQL).bind(threadId));
      const recentBatchIndex = wave2Stmts.length;
      wave2Stmts.push(
        auth.db
          .prepare(
            `SELECT role, content_text FROM messages
             WHERE thread_id = ?1 AND compaction_id IS NULL
             ORDER BY created_at ASC, id ASC LIMIT 40`,
          )
          .bind(threadId),
      );

      let wave2Results: D1Result<unknown>[];
      try {
        wave2Results = await auth.db.batch(wave2Stmts);
      } catch (err: unknown) {
        setDebugInfo(c, {
          stage: "turn_stream_reservation",
          model: selectedModel,
          credentialSource: creds.source,
          errorName: err instanceof Error ? err.name : "UnknownError",
        });
        if (reservationId !== null) {
          await auth.db
            .prepare(
              `UPDATE credit_balances
               SET reserved_inr = ROUND(MAX(0, reserved_inr - ?1), 4), updated_at = ?2
               WHERE user_id = ?3 AND usage_date = ?4`,
            )
            .bind(estimatedInr, Date.now(), auth.session.userId, usageDate)
            .run();
        }
        const errEnv = errorEnvelope({
          requestId,
          statusCode: 500,
          responseCode: "CREDIT_RESERVATION_FAILED",
          message: "Could not reserve hosted credits.",
          retryable: true,
        });
        return jsonResponse(requestId, errEnv);
      }

      const encoder = new TextEncoder();
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const writer = writable.getWriter();
      let writerClosed = false;
      const emit = async (event: string, data: unknown): Promise<void> => {
        if (writerClosed) {
          return;
        }
        try {
          await writer.write(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          writerClosed = true;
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

      const assistantMsgId = `msg_${crypto.randomUUID()}`;
      const db = auth.db;
      const userId = auth.session.userId;
      const prismBaseUrl = c.env.PRISM_BASE_URL?.trim() ?? "";

      const runStream = async (): Promise<void> => {
        let auxiliaryTokensUsed = 0;
        try {
          await emit("start", {
            requestId,
            threadId,
            userMessageId: userMsgId,
            assistantMessageId: assistantMsgId,
            model: selectedModel,
            credentialSource: creds.source,
          });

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
              { baseUrl: creds.baseUrl, apiKey: creds.apiKey },
              selectedModel,
              contextLength,
              threadId,
              compactPrompt.contentMd,
              now,
              fetch,
              { messageCount: precheckCount, totalTokens: precheckTokens },
            );
            if (compactionResult.compacted) {
              activeCompactionSummary = compactionResult.summaryMarkdown ?? activeCompactionSummary;
              const refreshedRes = await db
                .prepare(
                  `SELECT role, content_text FROM messages
                   WHERE thread_id = ?1 AND compaction_id IS NULL
                   ORDER BY created_at ASC, id ASC LIMIT 40`,
                )
                .bind(threadId)
                .all<{ role: string; content_text: string }>();
              recentMessages = refreshedRes.results ?? [];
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

          const completionPromise = streamChatCompletion(
            { baseUrl: creds.baseUrl, apiKey: creds.apiKey },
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
            async (deltaText) => {
              await emit("delta", { text: deltaText });
            },
          );

          const titlePrompt = promptMap.get("title.generate") ?? null;
          const titlePromise =
            thread.title_source === "pending"
              ? generateThreadTitle(
                  { baseUrl: creds.baseUrl, apiKey: creds.apiKey, model: selectedModel },
                  messageText,
                  titlePrompt?.contentMd ?? DEFAULT_TITLE_PROMPT_MD,
                )
              : null;

          const prismPromise =
            prismBaseUrl.length > 0 && precheckCount >= 2 && thread.title_source !== "pending"
              ? classifyTurnWithPrism(
                  { baseUrl: prismBaseUrl, apiKey: creds.apiKey },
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
          }

          let updatedTitle = thread.title;
          let updatedTitleSource = thread.title_source;
          let attemptedAutoTitle = false;
          if (titleSettled.status === "fulfilled" && titleSettled.value !== null) {
            updatedTitle = titleSettled.value.title;
            updatedTitleSource = titleSettled.value.source;
            attemptedAutoTitle = true;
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

          const titleStmtIndex = attemptedAutoTitle ? batchStmts.length : -1;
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
          }

          if (reservationId !== null) {
            const actualInr = computeActualInr(estTotalTokens + auxiliaryTokensUsed);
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
          if (titleStmtIndex >= 0 && (batchResults[titleStmtIndex]?.meta.changes ?? 0) === 0) {
            const latestThread = await db
              .prepare(`SELECT title, title_source FROM threads WHERE id = ?1`)
              .bind(threadId)
              .first<{ title: string; title_source: string }>();
            if (latestThread !== null) {
              updatedTitle = latestThread.title;
              updatedTitleSource = latestThread.title_source;
            }
          }

          await emit("done", {
            requestId,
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
            usage: {
              promptTokens: completion.usage.promptTokens,
              completionTokens: estCompletionTokens,
              totalTokens: estTotalTokens,
            },
            credentialSource: creds.source,
            decision,
          });
        } catch {
          if (reservationId !== null) {
            await settleOrReleaseOnTurnFailure(db, {
              userId,
              usageDate,
              reservationId,
              estimatedInr,
              auxiliaryTokensUsed,
            });
          }
          await emit("error", {
            requestId,
            responseCode: "TURN_UPSTREAM_FAILED",
            message: "Could not generate a response.",
            retryable: true,
          });
        } finally {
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
        const now = Date.now();
        const usageDate = utcDateKey(now);

        const preflight = await runTurnPreflight({
          c,
          db: auth.db,
          requestId,
          userId: auth.session.userId,
          threadId,
          body,
          now,
        });
        if (!preflight.ok) {
          return preflight.envelope;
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

        const estimatedInr = 0.5;
        let reservationId: string | null = null;

        if (creds.source === "hosted") {
          const reserveRes = await reserveHostedCredits(
            auth.db,
            requestId,
            auth.session.userId,
            usageDate,
            estimatedInr,
            policyRows,
            now,
          );
          if (!reserveRes.ok) {
            return reserveRes.envelope;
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
        const promptsStmt = buildActivePromptsStatement(auth.db, promptSlugs);

        const wave2Stmts: D1PreparedStatement[] = [];
        if (reservationId !== null) {
          wave2Stmts.push(
            auth.db
              .prepare(
                `INSERT INTO credit_reservations (id, user_id, usage_date, estimated_inr, status, expires_at, created_at)
                 VALUES (?1, ?2, ?3, ?4, 'reserved', ?5, ?6)`,
              )
              .bind(reservationId, auth.session.userId, usageDate, estimatedInr, now + 120_000, now),
          );
        }
        wave2Stmts.push(
          auth.db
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
        wave2Stmts.push(auth.db.prepare(COMPACTION_PRECHECK_SQL).bind(threadId));
        const recentBatchIndex = wave2Stmts.length;
        wave2Stmts.push(
          auth.db
            .prepare(
              `SELECT role, content_text FROM messages
               WHERE thread_id = ?1 AND compaction_id IS NULL
               ORDER BY created_at ASC, id ASC LIMIT 40`,
            )
            .bind(threadId),
        );

        let wave2Results: D1Result<unknown>[];
        try {
          wave2Results = await auth.db.batch(wave2Stmts);
        } catch (err: unknown) {
          const errName = err instanceof Error ? err.name : "UnknownError";
          const statusMatch =
            err instanceof Error ? /\bstatus\s+(\d{3})\b/i.exec(err.message) : null;
          setDebugInfo(c, {
            stage: "turn_upstream",
            model: selectedModel,
            credentialSource: creds.source,
            errorName: errName,
            ...(statusMatch?.[1] !== undefined ? { upstreamStatus: Number(statusMatch[1]) } : {}),
          });
          if (reservationId !== null) {
            await auth.db
              .prepare(
                `UPDATE credit_balances
                 SET reserved_inr = ROUND(MAX(0, reserved_inr - ?1), 4), updated_at = ?2
                 WHERE user_id = ?3 AND usage_date = ?4`,
              )
              .bind(estimatedInr, Date.now(), auth.session.userId, usageDate)
              .run();
          }
          return errorEnvelope({
            requestId,
            statusCode: 500,
            responseCode: "CREDIT_RESERVATION_FAILED",
            message: "Could not reserve hosted credits.",
            retryable: true,
          });
        }

        let auxiliaryTokensUsed = 0;

        try {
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
              auth.db,
              { baseUrl: creds.baseUrl, apiKey: creds.apiKey },
              selectedModel,
              contextLength,
              threadId,
              compactPrompt.contentMd,
              now,
              fetch,
              { messageCount: precheckCount, totalTokens: precheckTokens },
            );
            if (compactionResult.compacted) {
              activeCompactionSummary = compactionResult.summaryMarkdown ?? activeCompactionSummary;
              const refreshedRes = await auth.db
                .prepare(
                  `SELECT role, content_text FROM messages
                   WHERE thread_id = ?1 AND compaction_id IS NULL
                   ORDER BY created_at ASC, id ASC LIMIT 40`,
                )
                .bind(threadId)
                .all<{ role: string; content_text: string }>();
              recentMessages = refreshedRes.results ?? [];
            }
            if (
              compactionResult.usage !== undefined &&
              Number.isFinite(compactionResult.usage.totalTokens)
            ) {
              auxiliaryTokensUsed += Math.max(0, compactionResult.usage.totalTokens);
            }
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

          const completionPromise = createChatCompletion(
            { baseUrl: creds.baseUrl, apiKey: creds.apiKey },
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
                  { baseUrl: creds.baseUrl, apiKey: creds.apiKey, model: selectedModel },
                  messageText,
                  titlePrompt?.contentMd ?? DEFAULT_TITLE_PROMPT_MD,
                )
              : null;

          const prismBaseUrl = c.env.PRISM_BASE_URL?.trim() ?? "";
          const prismPromise =
            prismBaseUrl.length > 0 && precheckCount >= 2 && thread.title_source !== "pending"
              ? classifyTurnWithPrism(
                  { baseUrl: prismBaseUrl, apiKey: creds.apiKey },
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

          const assistantMsgId = `msg_${crypto.randomUUID()}`;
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
          const batchStmts: D1PreparedStatement[] = [
            auth.db
              .prepare(
                `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
                 VALUES (?1, ?2, 'assistant', ?3, ?4, ?5)`,
              )
              .bind(
                assistantMsgId,
                threadId,
                completion.content,
                completion.usage.completionTokens || estimateTokens(completion.content),
                endNow,
              ),
            auth.db
              .prepare(
                `UPDATE threads
                 SET last_activity_at = ?1, expires_at = ?2
                 WHERE id = ?3 AND user_id = ?4 AND expires_at > ?1`,
              )
              .bind(endNow, endNow + THIRTY_DAYS_MS, threadId, auth.session.userId),
          ];

          const titleStmtIndex = attemptedAutoTitle ? batchStmts.length : -1;
          if (attemptedAutoTitle) {
            batchStmts.push(
              auth.db
                .prepare(
                  `UPDATE threads
                   SET title = ?1, title_source = ?2
                   WHERE id = ?3 AND title_source = 'pending'`,
                )
                .bind(updatedTitle, updatedTitleSource, threadId),
            );
          }

          if (reservationId !== null) {
            const mainTokens = Number.isFinite(completion.usage.totalTokens)
              ? Math.max(0, completion.usage.totalTokens)
              : 0;
            const actualInr = computeActualInr(mainTokens + auxiliaryTokensUsed);
            batchStmts.push(
              ...buildSettleReservationStatements(auth.db, {
                userId: auth.session.userId,
                usageDate,
                reservationId,
                estimatedInr,
                actualInr,
                nowMs: endNow,
              }),
            );
          }

          const batchResults = await auth.db.batch(batchStmts);

          if (titleStmtIndex >= 0 && (batchResults[titleStmtIndex]?.meta.changes ?? 0) === 0) {
            const latestThread = await auth.db
              .prepare(`SELECT title, title_source FROM threads WHERE id = ?1`)
              .bind(threadId)
              .first<{ title: string; title_source: string }>();
            if (latestThread !== null) {
              updatedTitle = latestThread.title;
              updatedTitleSource = latestThread.title_source;
            }
          }

          return okEnvelope({
            requestId,
            data: {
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
              credentialSource: creds.source,
              decision,
            },
            message: "Turn completed.",
          });
        } catch (err: unknown) {
          const errName = err instanceof Error ? err.name : "UnknownError";
          const statusMatch =
            err instanceof Error ? /\bstatus\s+(\d{3})\b/i.exec(err.message) : null;
          setDebugInfo(c, {
            stage: "turn_upstream",
            model: selectedModel,
            credentialSource: creds.source,
            errorName: errName,
            ...(statusMatch?.[1] !== undefined ? { upstreamStatus: Number(statusMatch[1]) } : {}),
          });
          if (reservationId !== null) {
            await settleOrReleaseOnTurnFailure(auth.db, {
              userId: auth.session.userId,
              usageDate,
              reservationId,
              estimatedInr,
              auxiliaryTokensUsed,
            });
          }
          return errorEnvelope({
            requestId,
            statusCode: 502,
            responseCode: "TURN_UPSTREAM_FAILED",
            message: "Could not generate a response.",
            retryable: true,
          });
        }
      },
    );
  });
}
