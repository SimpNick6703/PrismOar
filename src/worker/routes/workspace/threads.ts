import type { Hono } from "hono";
import { errorEnvelope, okEnvelope, type ApiEnvelope } from "../../../shared/api-envelope.js";
import { isValidLearningMode } from "../../../shared/modes/registry.js";
import { asTrimmedString, parseRecord } from "../../../shared/runtime-guards.js";
import { writeAuditLog } from "../../audit.js";
import { searchTranscriptFts } from "../../compaction.js";
import type { AppEnv } from "../../env.js";
import {
  jsonResponse,
  readBoundedJson,
  readBoundedText,
  requireCsrf,
  requireSession,
  type AppContext,
  type AppVariables,
} from "../../http-utils.js";
import { sanitizeManualTitle } from "../../titles.js";
import {
  THIRTY_DAYS_MS,
  parseJsonRecord,
  runWithOptionalIdempotency,
} from "./ai-credentials.js";

/**
 * Registers workspace thread CRUD and transcript search routes.
 */
export function registerWorkspaceThreadRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: AppVariables }>,
): void {
  app.get("/api/threads", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const limitParam = Number(c.req.query("limit") ?? "30");
    const safeLimit = Number.isFinite(limitParam) ? Math.max(1, Math.min(50, Math.floor(limitParam))) : 30;
    const rows = await auth.db
      .prepare(
        `SELECT id, title, title_source, mode, starter_id, last_activity_at, expires_at, created_at
         FROM threads
         WHERE user_id = ?1 AND expires_at > ?2
         ORDER BY last_activity_at DESC
         LIMIT ?3`,
      )
      .bind(auth.session.userId, Date.now(), safeLimit)
      .all<{
        id: string;
        title: string;
        title_source: string;
        mode: string;
        starter_id: string | null;
        last_activity_at: number;
        expires_at: number;
        created_at: number;
      }>();

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: (rows.results ?? []).map((r) => ({
          id: r.id,
          title: r.title,
          titleSource: r.title_source,
          mode: r.mode,
          starterId: r.starter_id,
          lastActivityAt: r.last_activity_at,
          expiresAt: r.expires_at,
          createdAt: r.created_at,
        })),
        message: "Threads loaded.",
      }),
    );
  });

  app.post("/api/threads", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    const bounded = await readBoundedText(c, 8 * 1024);
    if (!bounded.ok) {
      return bounded.response;
    }
    const rawText = bounded.text;
    const body = parseJsonRecord(rawText);
    return runWithOptionalIdempotency(
      c,
      auth.db,
      auth.session.userId,
      "thread.create",
      rawText,
      async (): Promise<ApiEnvelope<unknown>> => {
        const mode = asTrimmedString(body?.["mode"]) || "guided_chat";
        if (!isValidLearningMode(mode)) {
          return errorEnvelope({
            requestId,
            statusCode: 400,
            responseCode: "INVALID_MODE",
            message: "Mode must be diagnose, guided_chat, or quest.",
            retryable: false,
          });
        }
        const starterId = asTrimmedString(body?.["starterId"]) || null;
        const id = `thr_${crypto.randomUUID()}`;
        const now = Date.now();
        const expiresAt = now + THIRTY_DAYS_MS;

        await auth.db
          .prepare(
            `INSERT INTO threads (id, user_id, title, title_source, mode, starter_id, last_activity_at, expires_at, created_at)
             VALUES (?1, ?2, 'New learning thread', 'pending', ?3, ?4, ?5, ?6, ?7)`,
          )
          .bind(id, auth.session.userId, mode, starterId, now, expiresAt, now)
          .run();

        return okEnvelope({
          requestId,
          statusCode: 201,
          data: { id, title: "New learning thread", titleSource: "pending", mode, starterId, lastActivityAt: now, expiresAt },
          message: "Thread created.",
        });
      },
    );
  });

  app.get("/api/threads/:id", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const threadId = c.req.param("id") ?? "";
    const now = Date.now();
    const thread = await auth.db
      .prepare(
        `SELECT id, title, title_source, mode, starter_id, graph_state_json, active_compaction_id, last_export_hash, last_activity_at, expires_at, created_at
         FROM threads WHERE id = ?1 AND user_id = ?2 AND expires_at > ?3`,
      )
      .bind(threadId, auth.session.userId, now)
      .first<{
        id: string;
        title: string;
        title_source: string;
        mode: string;
        starter_id: string | null;
        graph_state_json: string | null;
        active_compaction_id: string | null;
        last_export_hash: string | null;
        last_activity_at: number;
        expires_at: number;
        created_at: number;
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

    const messagesRes = await auth.db
      .prepare(
        `SELECT id, role, content_text, token_estimate, compaction_id, created_at
         FROM messages WHERE thread_id = ?1 ORDER BY created_at ASC LIMIT 200`,
      )
      .bind(threadId)
      .all<{
        id: string;
        role: string;
        content_text: string;
        token_estimate: number;
        compaction_id: string | null;
        created_at: number;
      }>();

    const compaction =
      thread.active_compaction_id !== null
        ? await auth.db
            .prepare(`SELECT id, summary_markdown, covered_message_count, model_used, created_at FROM compactions WHERE id = ?1`)
            .bind(thread.active_compaction_id)
            .first<{
              id: string;
              summary_markdown: string;
              covered_message_count: number;
              model_used: string;
              created_at: number;
            }>()
        : null;

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: {
          thread: {
            id: thread.id,
            title: thread.title,
            titleSource: thread.title_source,
            mode: thread.mode,
            starterId: thread.starter_id,
            graphStateJson: thread.graph_state_json,
            lastExportHash: thread.last_export_hash,
            lastActivityAt: thread.last_activity_at,
            expiresAt: thread.expires_at,
            createdAt: thread.created_at,
          },
          compaction,
          messages: (messagesRes.results ?? []).map((m) => ({
            id: m.id,
            role: m.role,
            contentText: m.content_text,
            tokenEstimate: m.token_estimate,
            compactionId: m.compaction_id,
            createdAt: m.created_at,
          })),
        },
        message: "Thread loaded.",
      }),
    );
  });

  app.patch("/api/threads/:id", async (c: AppContext) => {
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
    const parsed = await readBoundedJson(c, 8 * 1024);
    if (!parsed.ok) {
      return parsed.response;
    }
    const body = parseRecord(parsed.data);
    const title = sanitizeManualTitle(asTrimmedString(body?.["title"]), 80);
    const now = Date.now();
    const res = await auth.db
      .prepare(
        `UPDATE threads
         SET title = CASE WHEN ?1 != '' THEN ?1 ELSE title END,
             title_source = CASE WHEN ?1 != '' THEN 'manual' ELSE title_source END,
             last_activity_at = ?2,
             expires_at = ?3
         WHERE id = ?4 AND user_id = ?5 AND expires_at > ?2`,
      )
      .bind(title, now, now + THIRTY_DAYS_MS, threadId, auth.session.userId)
      .run();

    if ((res.meta.changes ?? 0) === 0) {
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

    let resolvedTitle = title;
    if (resolvedTitle.length === 0) {
      const current = await auth.db
        .prepare(`SELECT title FROM threads WHERE id = ?1 AND user_id = ?2 LIMIT 1`)
        .bind(threadId, auth.session.userId)
        .first<{ title: string }>();
      resolvedTitle = current?.title ?? "";
    }

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { id: threadId, updated: true, title: resolvedTitle },
        message: "Thread updated.",
      }),
    );
  });

  app.delete("/api/threads/:id", async (c: AppContext) => {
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
    const res = await auth.db
      .prepare(`DELETE FROM threads WHERE id = ?1 AND user_id = ?2`)
      .bind(threadId, auth.session.userId)
      .run();
    if ((res.meta.changes ?? 0) === 0) {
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
    await writeAuditLog(auth.db, {
      scope: "user",
      actorUserId: auth.session.userId,
      actorRole: auth.session.effectiveRole,
      actorDisplay: auth.session.displayName,
      action: "thread.delete",
      resourceType: "thread",
      resourceId: threadId,
      summary: "Deleted learning thread.",
      requestId,
    });
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { id: threadId, deleted: true },
        message: "Thread deleted.",
      }),
    );
  });

  app.get("/api/threads/:id/transcript/search", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const threadId = c.req.param("id") ?? "";
    const owned = await auth.db
      .prepare(`SELECT id FROM threads WHERE id = ?1 AND user_id = ?2 AND expires_at > ?3`)
      .bind(threadId, auth.session.userId, Date.now())
      .first<{ id: string }>();
    if (owned === null) {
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
    const q = c.req.query("q") ?? "";
    const hits = await searchTranscriptFts(auth.db, threadId, q, 15);
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: hits,
        message: "Transcript search completed.",
      }),
    );
  });
}
