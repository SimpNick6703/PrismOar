import { isTokenLimitFinishReason, type ReasoningEffort } from "../../../shared/reasoning.js";
import { parseFiniteNumber, parseRecord, parseString } from "../../../shared/runtime-guards.js";
import { estimateTokens, runCompactionIfNeeded, shouldCompactOnPromptSend } from "../../compaction.js";
import { readBatchRows } from "../../d1-rows.js";
import { setDebugInfo, type AppContext } from "../../http-utils.js";
import { emitTurnTrace, parseTraceDestRow } from "../../observability/emit-turn-trace.js";
import { parsePromptRows, renderPromptTemplate, type ActivePromptRow } from "../../prompts.js";
import { readRecentUncompactedMessagesFromBatch } from "../../recent-messages.js";
import type { ChatCompletionInput, ChatCompletionResult, ChatUsage, OpenAiCompatConfig } from "../../providers/ai/openai-compat.js";
import { classifyTurnWithPrism, type PrismTurnDecision } from "../../providers/ai/sarvam-prism.js";
import { redactObject } from "../../security.js";
import { DEFAULT_TITLE_PROMPT_MD, generateThreadTitle } from "../../titles.js";
import type { ResolvedAiCreds } from "./ai-credentials.js";
import { THIRTY_DAYS_MS } from "./workspace-helpers.js";
import { buildSettleReservationStatements, computeActualInr, settleOrReleaseOnTurnFailure } from "./turn-credits.js";

export interface PreparedTurn {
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
  readonly attachmentContext: string;
  readonly activeNodeContext: string;
  readonly creds: ResolvedAiCreds;
  readonly selectedModel: string;
  readonly reasoningEffort?: Exclude<ReasoningEffort, "default"> | undefined;
  readonly contextLength: number;
  readonly wave2Results: readonly D1Result<unknown>[];
  readonly promptsBatchIndex: number;
  readonly precheckBatchIndex: number;
  readonly recentBatchIndex: number;
  readonly otlpBatchIndex?: number | undefined;
}

export interface TurnStartPayload {
  readonly requestId: string;
  readonly threadId: string;
  readonly userMessageId: string;
  readonly assistantMessageId: string;
  readonly model: string;
  readonly credentialSource: ResolvedAiCreds["source"];
}

export interface TurnCompletionPayload {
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
  readonly finishReason: string;
  readonly usage: ChatUsage;
  readonly streamUsage: ChatUsage;
  readonly credentialSource: ResolvedAiCreds["source"];
  readonly decision: PrismTurnDecision | null;
}

export interface TurnExecutionAdapter<TResult> {
  readonly mode: "stream" | "json";
  readonly signal?: AbortSignal | undefined;
  readonly onStart?: ((payload: TurnStartPayload) => void | Promise<void>) | undefined;
  readonly runCompletion: (config: OpenAiCompatConfig, input: ChatCompletionInput) => Promise<ChatCompletionResult>;
  readonly onComplete: (payload: TurnCompletionPayload) => Promise<TResult> | TResult;
  readonly onError: (errorMessage?: string) => Promise<TResult> | TResult;
}

function parseActivePromptRow(value: unknown): ActivePromptRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const slug = parseString(rec["slug"]), allowed_vars_json = parseString(rec["allowed_vars_json"]);
  const version_id = parseString(rec["version_id"]), content_md = parseString(rec["content_md"]);
  return slug && allowed_vars_json && version_id && content_md ? { slug, allowed_vars_json, version_id, content_md } : null;
}

function parsePrecheckRow(value: unknown): { readonly cnt: number; readonly total_tokens: number } | null {
  const rec = parseRecord(value);
  const cnt = rec ? parseFiniteNumber(rec["cnt"]) : null, total_tokens = rec ? parseFiniteNumber(rec["total_tokens"]) : null;
  return cnt !== null && total_tokens !== null ? { cnt, total_tokens } : null;
}

function parseThreadTitleRow(value: unknown): { readonly title: string; readonly title_source: string } | null {
  const rec = parseRecord(value);
  const title = rec ? parseString(rec["title"]) : null, title_source = rec ? parseString(rec["title_source"]) : null;
  return title !== null && title_source !== null ? { title, title_source } : null;
}

export function clampNonNegativeTokens(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

/**
 * Computes consistent completion and total billing tokens across both SSE and JSON paths,
 * applying the same zero-usage fallback when upstream omits or zeroes token counts.
 */
export function computeTurnBillingTokens(params: {
  readonly usage: ChatUsage;
  readonly content: string;
  readonly precheckTokens: number;
}): { readonly completionTokens: number; readonly totalTokens: number } {
  const clampedCompletion = clampNonNegativeTokens(params.usage.completionTokens);
  const clampedTotal = clampNonNegativeTokens(params.usage.totalTokens);
  const completionTokens = clampedCompletion > 0 ? clampedCompletion : estimateTokens(params.content);
  const totalTokens =
    clampedTotal > 0 ? clampedTotal : clampNonNegativeTokens(params.precheckTokens) + completionTokens;
  return { completionTokens, totalTokens };
}

export function recordUpstreamDebugError(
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

/**
 * Upserts structured failure diagnostics into request_logs when an async SSE stream
 * fails after 200 headers have already been flushed to the client.
 */
export async function persistStreamFailureLog(
  db: D1Database,
  params: { readonly c: AppContext; readonly requestId: string; readonly startedAt: number; readonly statusCode: number; readonly responseCode: string },
): Promise<void> {
  const { c, requestId, startedAt, statusCode, responseCode } = params;
  const debugInfo = c.get("debugInfo");
  const safeDebugJson = debugInfo !== undefined ? JSON.stringify(redactObject(debugInfo)).slice(0, 4096) : null;
  const latencyMs = Math.max(0, Math.round(Date.now() - startedAt));
  try {
    await db
      .prepare(
        `INSERT INTO request_logs
         (request_id, trace_id, route, method, user_id, actual_role, effective_role,
          status_code, response_code, latency_ms, debug_json, created_at)
         VALUES (?1, NULL, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(request_id) DO UPDATE SET
           status_code = excluded.status_code, response_code = excluded.response_code,
           latency_ms = excluded.latency_ms, debug_json = excluded.debug_json`,
      )
      .bind(
        requestId, c.req.path.slice(0, 200), c.req.method.toUpperCase().slice(0, 16),
        c.get("userId") ?? null, c.get("actualRole") ?? null, c.get("effectiveRole") ?? null,
        statusCode, responseCode.slice(0, 64), latencyMs, safeDebugJson, startedAt,
      )
      .run();
  } catch {
    // Never prevent SSE stream teardown due to diagnostic logging failures.
  }
}

export function extractSafeTurnErrorMessage(err: unknown): string {
  if (!(err instanceof Error)) {
    return "Could not generate a response.";
  }
  const msg = err.message.trim();
  if (/Upstream SSE error:/i.test(msg)) {
    return msg.slice(0, 180);
  }
  if (/status\s+429\b/i.test(msg)) {
    return "Provider rate limit reached. Wait a moment and try again.";
  }
  if (/status\s+401\b|status\s+403\b/i.test(msg)) {
    return "Provider rejected the API key or model access for this request.";
  }
  const detailMatch = /^Chat completion failed with status\s+(\d{3}):\s*(.+)$/i.exec(msg);
  if (detailMatch !== null && detailMatch[1] !== undefined && detailMatch[2] !== undefined) {
    return `Provider error (HTTP ${detailMatch[1]}): ${detailMatch[2].slice(0, 160)}`;
  }
  if (/timed?\s*out|AbortError/i.test(msg) || err.name === "TimeoutError") {
    return "Upstream model timed out before completing the response.";
  }
  return "Could not generate a response.";
}

function scheduleTurnTrace(p: PreparedTurn, params: {
  readonly status: "ok" | "error";
  readonly finishReason: string;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly estimatedCostInr?: number | undefined;
  readonly prismRoute?: string | undefined;
  readonly prismConfidence?: number | undefined;
  readonly systemPrompt?: string | undefined;
  readonly assistantMessage?: string | undefined;
}): void {
  const prefetchedRows =
    p.otlpBatchIndex !== undefined && p.otlpBatchIndex >= 0
      ? readBatchRows(p.wave2Results[p.otlpBatchIndex], parseTraceDestRow)
      : undefined;
  if (prefetchedRows !== undefined && prefetchedRows.length === 0) {
    return;
  }
  const tracePromise = emitTurnTrace(
    p.db,
    p.c.env,
    {
      requestId: p.requestId,
      userId: p.userId,
      threadId: p.threadId,
      model: p.selectedModel,
      credentialSource: p.creds.source,
      finishReason: params.finishReason,
      status: params.status,
      startedAtMs: p.now,
      endedAtMs: Date.now(),
      promptTokens: params.promptTokens,
      completionTokens: params.completionTokens,
      totalTokens: params.totalTokens,
      ...(p.reasoningEffort !== undefined ? { reasoningEffort: p.reasoningEffort } : {}),
      ...(params.estimatedCostInr !== undefined ? { estimatedCostInr: params.estimatedCostInr } : {}),
      ...(params.prismRoute !== undefined ? { prismRoute: params.prismRoute } : {}),
      ...(params.prismConfidence !== undefined ? { prismConfidence: params.prismConfidence } : {}),
      ...(params.systemPrompt !== undefined ? { systemPrompt: params.systemPrompt } : {}),
      userMessage: p.messageText,
      ...(params.assistantMessage !== undefined ? { assistantMessage: params.assistantMessage } : {}),
    },
    fetch,
    prefetchedRows,
  );
  try {
    p.c.executionCtx.waitUntil(tracePromise);
  } catch {
    void tracePromise;
  }
}

/**
 * Executes a prepared chat turn across compaction, parallel completion/title/Prism calls,
 * message persistence, and hosted credit settlement or failure release.
 */
export async function executePreparedTurn<TResult>(
  p: PreparedTurn,
  adapter: TurnExecutionAdapter<TResult>,
): Promise<TResult> {
  let auxiliaryTokensUsed = 0;
  let resolvedSystemPrompt: string | undefined;

  try {
    if (adapter.onStart !== undefined) {
      await adapter.onStart({
        requestId: p.requestId,
        threadId: p.threadId,
        userMessageId: p.userMsgId,
        assistantMessageId: p.assistantMsgId,
        model: p.selectedModel,
        credentialSource: p.creds.source,
      });
    }

    const promptRows =
      p.promptsBatchIndex >= 0 ? readBatchRows(p.wave2Results[p.promptsBatchIndex], parseActivePromptRow) : [];
    const promptMap = parsePromptRows(promptRows);
    const precheckRows = readBatchRows(p.wave2Results[p.precheckBatchIndex], parsePrecheckRow);
    const precheckCount = precheckRows[0]?.cnt ?? 0;
    const attachmentTokens = p.attachmentContext.length > 0 ? estimateTokens(p.attachmentContext) : 0;
    const precheckTokens = (precheckRows[0]?.total_tokens ?? 0) + attachmentTokens;

    let activeCompactionSummary = p.thread.active_compaction_summary ?? "";
    let recentMessages = readRecentUncompactedMessagesFromBatch(p.wave2Results[p.recentBatchIndex]);

    const compactPrompt = promptMap.get("compaction.summarize") ?? null;
    if (compactPrompt !== null && precheckCount >= 4 && shouldCompactOnPromptSend(precheckTokens, p.contextLength)) {
      const compactionResult = await runCompactionIfNeeded(
        p.db,
        { baseUrl: p.creds.baseUrl, apiKey: p.creds.apiKey, signal: adapter.signal },
        p.selectedModel,
        p.contextLength,
        p.threadId,
        compactPrompt.contentMd,
        p.now,
        fetch,
        { messageCount: precheckCount, totalTokens: precheckTokens, includeRefreshedMessages: true },
      );
      if (compactionResult.compacted) {
        activeCompactionSummary = compactionResult.summaryMarkdown ?? activeCompactionSummary;
        if (compactionResult.refreshedMessages !== undefined) {
          recentMessages = compactionResult.refreshedMessages;
        }
      }
      auxiliaryTokensUsed += clampNonNegativeTokens(compactionResult.usage?.totalTokens);
    }

    const systemPromptRec = promptMap.get(`mode.${p.thread.mode}`) ?? promptMap.get("chat.system") ?? null;
    const systemPrompt =
      systemPromptRec !== null
        ? renderPromptTemplate(
            systemPromptRec.contentMd,
            { active_node_context: p.activeNodeContext, compaction_summary: activeCompactionSummary },
            systemPromptRec.allowedVars,
          )
        : "You are a concise technical mentor.";
    resolvedSystemPrompt = systemPrompt;

    const outboundMessages: Array<{ readonly role: "system" | "user" | "assistant"; readonly content: string }> = [
      { role: "system", content: systemPrompt },
      ...recentMessages.map((m) => ({
        role: (m.role === "assistant" ? "assistant" : "user") as "user" | "assistant",
        content: m.content_text,
      })),
    ];
    if (p.attachmentContext.length > 0) {
      const lastIdx = outboundMessages.length - 1;
      const lastMsg = outboundMessages[lastIdx];
      if (lastMsg !== undefined && lastMsg.role === "user") {
        outboundMessages[lastIdx] = {
          role: "user",
          content: `${lastMsg.content}\n\n--- Attached Document Notes ---\n${p.attachmentContext}`,
        };
      } else {
        outboundMessages.push({
          role: "user",
          content: `--- Attached Document Notes ---\n${p.attachmentContext}`,
        });
      }
    }

    const aiConfig = { baseUrl: p.creds.baseUrl, apiKey: p.creds.apiKey, signal: adapter.signal };
    const completionPromise = adapter.runCompletion(aiConfig, {
      model: p.selectedModel,
      contextLength: p.contextLength,
      ...(p.reasoningEffort !== undefined ? { reasoningEffort: p.reasoningEffort } : {}),
      messages: outboundMessages,
    });

    const titlePrompt = promptMap.get("title.generate") ?? null;
    const titlePromise =
      p.thread.title_source === "pending"
        ? generateThreadTitle({ ...aiConfig, model: p.selectedModel }, p.messageText, titlePrompt?.contentMd ?? DEFAULT_TITLE_PROMPT_MD)
        : null;

    const prismPromise =
      p.prismBaseUrl.length > 0 && precheckCount >= 2 && p.thread.title_source !== "pending"
        ? classifyTurnWithPrism(
            { baseUrl: p.prismBaseUrl, apiKey: p.creds.apiKey, signal: adapter.signal },
            { topicTitle: p.thread.title, activeNodeContext: p.activeNodeContext, message: p.messageText },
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
      const { model, route, confidence, probabilities, offTopicProb } = prismSettled.value;
      decision = { model, route, confidence, probabilities, offTopicProb };
    } else if (prismSettled.status === "rejected") {
      setDebugInfo(p.c, {
        prismFallback: true,
        prismErrorName: prismSettled.reason instanceof Error ? prismSettled.reason.name : "UnknownError",
      });
    }

    let updatedTitle = p.thread.title;
    let updatedTitleSource = p.thread.title_source;
    let attemptedAutoTitle = false;
    if (titleSettled.status === "fulfilled" && titleSettled.value !== null) {
      updatedTitle = titleSettled.value.title;
      updatedTitleSource = titleSettled.value.source;
      attemptedAutoTitle = true;
      if (updatedTitleSource === "fallback") {
        setDebugInfo(p.c, { titleFallback: true, model: p.selectedModel });
      }
    }

    const endNow = Date.now();
    const { completionTokens: estCompletionTokens, totalTokens: estTotalTokens } =
      computeTurnBillingTokens({ usage: completion.usage, content: completion.content, precheckTokens });

    const batchStmts: D1PreparedStatement[] = [
      p.db
        .prepare(`INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at) VALUES (?1, ?2, 'assistant', ?3, ?4, ?5)`)
        .bind(p.assistantMsgId, p.threadId, completion.content, estCompletionTokens, endNow),
      p.db
        .prepare(`UPDATE threads SET last_activity_at = ?1, expires_at = ?2 WHERE id = ?3 AND user_id = ?4 AND expires_at > ?1`)
        .bind(endNow, endNow + THIRTY_DAYS_MS, p.threadId, p.userId),
    ];

    let titleReadStmtIndex = -1;
    if (attemptedAutoTitle) {
      batchStmts.push(
        p.db
          .prepare(`UPDATE threads SET title = ?1, title_source = ?2 WHERE id = ?3 AND title_source = 'pending'`)
          .bind(updatedTitle, updatedTitleSource, p.threadId),
      );
      titleReadStmtIndex = batchStmts.length;
      batchStmts.push(p.db.prepare(`SELECT title, title_source FROM threads WHERE id = ?1 LIMIT 1`).bind(p.threadId));
    }

    const estimatedCostInr = computeActualInr(estTotalTokens + auxiliaryTokensUsed);
    if (p.reservationId !== null) {
      batchStmts.push(
        ...buildSettleReservationStatements(p.db, {
          userId: p.userId,
          usageDate: p.usageDate,
          reservationId: p.reservationId,
          estimatedInr: p.estimatedInr,
          actualInr: estimatedCostInr,
          nowMs: endNow,
        }),
      );
    }

    const batchResults = await p.db.batch(batchStmts);
    if (titleReadStmtIndex >= 0) {
      const latestThread = readBatchRows(batchResults[titleReadStmtIndex], parseThreadTitleRow)[0];
      if (latestThread !== undefined) {
        updatedTitle = latestThread.title;
        updatedTitleSource = latestThread.title_source;
      }
    }

    const finishReason = completion.finishReason || "stop";
    if (isTokenLimitFinishReason(finishReason) || finishReason === "content_filter") {
      setDebugInfo(p.c, { finishReason, model: completion.model });
    }

    scheduleTurnTrace(p, {
      status: "ok",
      finishReason,
      promptTokens: clampNonNegativeTokens(completion.usage.promptTokens),
      completionTokens: estCompletionTokens,
      totalTokens: estTotalTokens,
      estimatedCostInr,
      ...(decision !== null
        ? { prismRoute: decision.route, prismConfidence: decision.confidence }
        : {}),
      systemPrompt,
      assistantMessage: completion.content,
    });

    return await adapter.onComplete({
      threadId: p.threadId,
      title: updatedTitle,
      titleSource: updatedTitleSource,
      userMessageId: p.userMsgId,
      assistantMessage: { id: p.assistantMsgId, role: "assistant", contentText: completion.content, createdAt: endNow },
      model: completion.model,
      finishReason,
      usage: completion.usage,
      streamUsage: {
        promptTokens: clampNonNegativeTokens(completion.usage.promptTokens),
        completionTokens: estCompletionTokens,
        totalTokens: estTotalTokens,
      },
      credentialSource: p.creds.source,
      decision,
    });
  } catch (err: unknown) {
    recordUpstreamDebugError(p.c, "turn_upstream", p.selectedModel, p.creds.source, err);
    scheduleTurnTrace(p, {
      status: "error",
      finishReason: "error",
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: auxiliaryTokensUsed,
      ...(resolvedSystemPrompt !== undefined ? { systemPrompt: resolvedSystemPrompt } : {}),
    });
    if (p.reservationId !== null) {
      try {
        await settleOrReleaseOnTurnFailure(p.db, {
          userId: p.userId,
          usageDate: p.usageDate,
          reservationId: p.reservationId,
          estimatedInr: p.estimatedInr,
          auxiliaryTokensUsed,
        });
      } catch (releaseErr: unknown) {
        setDebugInfo(p.c, { creditReleaseError: releaseErr instanceof Error ? releaseErr.name : "UnknownError" });
      }
    }
    return await adapter.onError(extractSafeTurnErrorMessage(err));
  }
}
