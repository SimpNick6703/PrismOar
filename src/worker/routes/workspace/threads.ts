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
    const rawLimit = c.req.query("limit");
    const parsedLimit = rawLimit !== undefined && rawLimit.trim().length > 0 ? Number(rawLimit) : 50;
    const safeLimit = Number.isFinite(parsedLimit)
      ? Math.max(1, Math.min(100, Math.floor(parsedLimit)))
      : 50;
    const includeCompacted = c.req.query("includeCompacted") === "true";

    const rawBefore = c.req.query("before");
    let beforeCreatedAt: number | null = null;
    let beforeId: string | null = null;
    if (rawBefore !== undefined && rawBefore.length > 0) {
      const sepIndex = rawBefore.indexOf(":");
      const tsPart = sepIndex > 0 ? rawBefore.slice(0, sepIndex) : "";
      const idPart = sepIndex > 0 ? rawBefore.slice(sepIndex + 1) : "";
      const tsNum = Number(tsPart);
      if (
        sepIndex <= 0 ||
        !/^\d+$/.test(tsPart) ||
        !Number.isSafeInteger(tsNum) ||
        tsNum <= 0 ||
        idPart.length === 0 ||
        idPart.length > 128
      ) {
        return jsonResponse<null>(
          requestId,
          errorEnvelope({
            requestId,
            statusCode: 400,
            responseCode: "INVALID_CURSOR",
            message: "Invalid pagination cursor.",
            retryable: false,
          }),
        );
      }
      beforeCreatedAt = tsNum;
      beforeId = idPart;
    }

    const now = Date.now();
    const threadStmt = auth.db
      .prepare(
        `SELECT
           t.id, t.title, t.title_source, t.mode, t.starter_id, t.graph_state_json,
           t.active_compaction_id, t.last_export_hash, t.last_activity_at, t.expires_at, t.created_at,
           c.id AS compaction_id,
           c.summary_markdown AS compaction_summary_markdown,
           c.covered_message_count AS compaction_covered_message_count,
           c.model_used AS compaction_model_used,
           c.created_at AS compaction_created_at
         FROM threads t
         LEFT JOIN compactions c ON c.id = t.active_compaction_id
         WHERE t.id = ?1 AND t.user_id = ?2 AND t.expires_at > ?3
         LIMIT 1`,
      )
      .bind(threadId, auth.session.userId, now);

    const compactionFilter = includeCompacted ? "" : " AND compaction_id IS NULL";
    const messagesStmt =
      beforeCreatedAt !== null && beforeId !== null
        ? auth.db
            .prepare(
              `SELECT id, role, content_text, token_estimate, compaction_id, created_at
               FROM messages
               WHERE thread_id = ?1${compactionFilter}
                 AND (created_at < ?2 OR (created_at = ?2 AND id < ?3))
               ORDER BY created_at DESC, id DESC
               LIMIT ?4`,
            )
            .bind(threadId, beforeCreatedAt, beforeId, safeLimit + 1)
        : auth.db
            .prepare(
              `SELECT id, role, content_text, token_estimate, compaction_id, created_at
               FROM messages
               WHERE thread_id = ?1${compactionFilter}
               ORDER BY created_at DESC, id DESC
               LIMIT ?2`,
            )
            .bind(threadId, safeLimit + 1);

    const batchResults = await auth.db.batch([threadStmt, messagesStmt]);

    interface JoinedThreadRow {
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
      compaction_id: string | null;
      compaction_summary_markdown: string | null;
      compaction_covered_message_count: number | null;
      compaction_model_used: string | null;
      compaction_created_at: number | null;
    }

    interface MessageRow {
      id: string;
      role: string;
      content_text: string;
      token_estimate: number;
      compaction_id: string | null;
      created_at: number;
    }

    const threadRows = (batchResults[0]?.results ?? []) as JoinedThreadRow[];
    const thread = threadRows[0] ?? null;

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

    const rawMessages = (batchResults[1]?.results ?? []) as MessageRow[];
    const hasMore = rawMessages.length > safeLimit;
    const pageDesc = hasMore ? rawMessages.slice(0, safeLimit) : rawMessages;
    const pageAsc = [...pageDesc].reverse();
    const oldest = pageAsc[0];
    const nextBefore =
      hasMore && oldest !== undefined ? `${oldest.created_at}:${oldest.id}` : null;

    const compaction =
      thread.active_compaction_id !== null &&
      thread.compaction_id !== null &&
      thread.compaction_summary_markdown !== null &&
      thread.compaction_covered_message_count !== null &&
      thread.compaction_model_used !== null &&
      thread.compaction_created_at !== null
        ? {
            id: thread.compaction_id,
            summary_markdown: thread.compaction_summary_markdown,
            covered_message_count: thread.compaction_covered_message_count,
            model_used: thread.compaction_model_used,
            created_at: thread.compaction_created_at,
          }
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
          messages: pageAsc.map((m) => ({
            id: m.id,
            role: m.role,
            contentText: m.content_text,
            tokenEstimate: m.token_estimate,
            compactionId: m.compaction_id,
            createdAt: m.created_at,
          })),
          pagination: {
            hasMore,
            nextBefore,
          },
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
