import type { Hono } from "hono";
import { errorEnvelope, okEnvelope } from "../../../shared/api-envelope.js";
import { utcDateKey } from "../../../shared/format-time.js";
import { asRecord, asString } from "../../../shared/type-guards.js";
import { estimateTokens, runCompactionIfNeeded } from "../../compaction.js";
import { evaluateCreditPolicy } from "../../credits.js";
import type { AppEnv } from "../../env.js";
import {
  jsonResponse,
  requireCsrf,
  requireSession,
  type AppContext,
  type AppVariables,
} from "../../http-utils.js";
import { fetchActivePrompt, renderPromptTemplate } from "../../prompts.js";
import { createChatCompletion } from "../../providers/ai/openai-compat.js";
import { moderateInput } from "../../providers/moderation/openai-moderation.js";
import { getCreditPolicy } from "../../settings-store.js";
import { generateThreadTitle } from "../../titles.js";
import { THIRTY_DAYS_MS, resolveAiCredentials } from "./ai-credentials.js";

/**
 * Registers the authenticated thread turn execution route (moderation, credit
 * reservation/settlement, compaction, completion, and auto-title generation).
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
    const thread = await auth.db
      .prepare(
        `SELECT id, title, title_source, mode, active_compaction_id
         FROM threads WHERE id = ?1 AND user_id = ?2`,
      )
      .bind(threadId, auth.session.userId)
      .first<{
        id: string;
        title: string;
        title_source: string;
        mode: string;
        active_compaction_id: string | null;
      }>();
    if (thread === null) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 404,
          responseCode: "THREAD_NOT_FOUND",
          message: "Thread not found.",
          retryable: false,
        }),
      );
    }

    let body: Record<string, unknown> | null = null;
    try {
      body = asRecord(await c.req.json());
    } catch {
      body = null;
    }
    const messageText = asString(body?.["message"]);
    if (messageText.length === 0 || messageText.length > 16_000) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_MESSAGE",
          message: "Message must be between 1 and 16000 characters.",
          retryable: false,
        }),
      );
    }
    const now = Date.now();
    const prefs = await auth.db
      .prepare(`SELECT moderation_opt_out FROM user_preferences WHERE user_id = ?1`)
      .bind(auth.session.userId)
      .first<{ moderation_opt_out: number }>();

    if (
      prefs?.moderation_opt_out !== 1 &&
      c.env.MODERATION_API_KEY !== undefined &&
      c.env.MODERATION_API_KEY.length > 0 &&
      c.env.MODERATION_BASE_URL !== undefined &&
      c.env.MODERATION_BASE_URL.length > 0
    ) {
      const verdict = await moderateInput(
        {
          baseUrl: c.env.MODERATION_BASE_URL,
          apiKey: c.env.MODERATION_API_KEY,
          model: c.env.MODERATION_MODEL_NAME ?? "omni-moderation-latest",
          failMode: c.env.MODERATION_FAIL_MODE === "open" ? "open" : "closed",
        },
        messageText,
      );
      if (!verdict.allowed) {
        return jsonResponse(
          requestId,
          errorEnvelope({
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
        );
      }
    }

    const sessionKey = c.req.header("X-Sarvam-Key") ?? null;
    const creds = await resolveAiCredentials(auth.db, c.env, auth.session.userId, sessionKey, now);
    if (creds === null) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 503,
          responseCode: "AI_PROVIDER_UNCONFIGURED",
          message: "No hosted or BYOK API key is configured.",
          retryable: false,
        }),
      );
    }

    const selectedModel = asString(body?.["model"]) || creds.preferredModel;
    const contextLengthRaw = Number(body?.["contextLength"] ?? "128000");
    const contextLength = Number.isFinite(contextLengthRaw) && contextLengthRaw > 0 ? contextLengthRaw : 128_000;
    const estimatedInr = 0.5;
    let reservationId: string | null = null;
    const usageDate = utcDateKey(now);

    if (creds.source === "hosted") {
      const policy = await getCreditPolicy(auth.db, now);
      const check = evaluateCreditPolicy(policy);
      if (!check.allowed) {
        return jsonResponse<null>(
          requestId,
          errorEnvelope({
            requestId,
            statusCode: 402,
            responseCode: check.responseCode ?? "HOSTED_CREDITS_DISABLED",
            message: "Hosted credits unavailable.",
            retryable: false,
          }),
        );
      }
      const bal = await auth.db
        .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = ?1 AND usage_date = ?2`)
        .bind(auth.session.userId, usageDate)
        .first<{ spent_inr: number; reserved_inr: number }>();
      const currentUsed = (bal?.spent_inr ?? 0) + (bal?.reserved_inr ?? 0);
      if (currentUsed + estimatedInr > policy.dailyLimitInr) {
        return jsonResponse<null>(
          requestId,
          errorEnvelope({
            requestId,
            statusCode: 429,
            responseCode: "DAILY_CREDIT_LIMIT_REACHED",
            message: "Daily hosted credit limit reached.",
            retryable: false,
          }),
        );
      }
      reservationId = `res_${crypto.randomUUID()}`;
      await auth.db.batch([
        auth.db
          .prepare(
            `INSERT INTO credit_balances (user_id, usage_date, spent_inr, reserved_inr, updated_at)
             VALUES (?1, ?2, 0, ?3, ?4)
             ON CONFLICT(user_id, usage_date) DO UPDATE SET reserved_inr = reserved_inr + ?3, updated_at = ?4`,
          )
          .bind(auth.session.userId, usageDate, estimatedInr, now),
        auth.db
          .prepare(
            `INSERT INTO credit_reservations (id, user_id, usage_date, estimated_inr, status, expires_at, created_at)
             VALUES (?1, ?2, ?3, ?4, 'reserved', ?5, ?6)`,
          )
          .bind(reservationId, auth.session.userId, usageDate, estimatedInr, now + 120_000, now),
      ]);
    }

    const userMsgId = `msg_${crypto.randomUUID()}`;
    await auth.db
      .prepare(
        `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
         VALUES (?1, ?2, 'user', ?3, ?4, ?5)`,
      )
      .bind(userMsgId, threadId, messageText, estimateTokens(messageText), now)
      .run();

    try {
      const compactPrompt = await fetchActivePrompt(auth.db, "compaction.summarize");
      if (compactPrompt !== null) {
        await runCompactionIfNeeded(
          auth.db,
          { baseUrl: creds.baseUrl, apiKey: creds.apiKey },
          selectedModel,
          contextLength,
          threadId,
          compactPrompt.contentMd,
          now,
        );
      }

      const systemPromptRec =
        (await fetchActivePrompt(auth.db, `mode.${thread.mode}`)) ??
        (await fetchActivePrompt(auth.db, "chat.system"));
      const activeCompaction = await auth.db
        .prepare(
          `SELECT c.summary_markdown FROM threads t
           JOIN compactions c ON c.id = t.active_compaction_id
           WHERE t.id = ?1`,
        )
        .bind(threadId)
        .first<{ summary_markdown: string }>();

      const systemPrompt =
        systemPromptRec !== null
          ? renderPromptTemplate(
              systemPromptRec.contentMd,
              {
                active_node_context: asString(body?.["activeNodeContext"]),
                compaction_summary: activeCompaction?.summary_markdown ?? "",
              },
              systemPromptRec.allowedVars,
            )
          : "You are a concise technical mentor.";

      const recentRes = await auth.db
        .prepare(
          `SELECT role, content_text FROM messages
           WHERE thread_id = ?1 AND compaction_id IS NULL
           ORDER BY created_at ASC LIMIT 40`,
        )
        .bind(threadId)
        .all<{ role: string; content_text: string }>();

      const completion = await createChatCompletion(
        { baseUrl: creds.baseUrl, apiKey: creds.apiKey },
        {
          model: selectedModel,
          messages: [
            { role: "system", content: systemPrompt },
            ...(recentRes.results ?? []).map((m) => ({
              role: (m.role === "assistant" ? "assistant" : "user") as "user" | "assistant",
              content: m.content_text,
            })),
          ],
        },
      );

      const assistantMsgId = `msg_${crypto.randomUUID()}`;
      let updatedTitle = thread.title;
      let updatedTitleSource = thread.title_source;
      if (thread.title_source === "pending") {
        const titlePrompt = await fetchActivePrompt(auth.db, "title.generate");
        const generated = await generateThreadTitle(
          { baseUrl: creds.baseUrl, apiKey: creds.apiKey, model: selectedModel },
          messageText,
          titlePrompt?.contentMd ?? "Return a short title (<=5 words):\n{{first_message}}",
        );
        updatedTitle = generated.title;
        updatedTitleSource = generated.source;
      }

      const endNow = Date.now();
      const batchStmts: D1PreparedStatement[] = [
        auth.db
          .prepare(
            `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
             VALUES (?1, ?2, 'assistant', ?3, ?4, ?5)`,
          )
          .bind(assistantMsgId, threadId, completion.content, completion.usage.completionTokens || estimateTokens(completion.content), endNow),
        auth.db
          .prepare(
            `UPDATE threads
             SET title = ?1, title_source = ?2, last_activity_at = ?3, expires_at = ?4
             WHERE id = ?5`,
          )
          .bind(updatedTitle, updatedTitleSource, endNow, endNow + THIRTY_DAYS_MS, threadId),
      ];

      if (reservationId !== null) {
        const actualInr = Math.max(0.01, Number(((completion.usage.totalTokens / 1000) * 0.05).toFixed(4)));
        batchStmts.push(
          auth.db
            .prepare(`UPDATE credit_reservations SET status = 'settled', actual_inr = ?1 WHERE id = ?2`)
            .bind(actualInr, reservationId),
          auth.db
            .prepare(
              `UPDATE credit_balances
               SET reserved_inr = MAX(0, reserved_inr - ?1), spent_inr = spent_inr + ?2, updated_at = ?3
               WHERE user_id = ?4 AND usage_date = ?5`,
            )
            .bind(estimatedInr, actualInr, endNow, auth.session.userId, usageDate),
        );
      }

      await auth.db.batch(batchStmts);

      return jsonResponse(
        requestId,
        okEnvelope({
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
          },
          message: "Turn completed.",
        }),
      );
    } catch {
      if (reservationId !== null) {
        await auth.db.batch([
          auth.db.prepare(`UPDATE credit_reservations SET status = 'released' WHERE id = ?1`).bind(reservationId),
          auth.db
            .prepare(
              `UPDATE credit_balances SET reserved_inr = MAX(0, reserved_inr - ?1), updated_at = ?2
               WHERE user_id = ?3 AND usage_date = ?4`,
            )
            .bind(estimatedInr, Date.now(), auth.session.userId, usageDate),
        ]);
      }
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 502,
          responseCode: "TURN_UPSTREAM_FAILED",
          message: "Could not generate a response.",
          retryable: true,
        }),
      );
    }
  });
}
