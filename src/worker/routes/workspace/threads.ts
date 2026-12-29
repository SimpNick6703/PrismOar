import type { Hono } from "hono";
import { errorEnvelope, okEnvelope, type ApiEnvelope } from "../../../shared/api-envelope.js";
import { isValidLearningMode } from "../../../shared/modes/mode-ids.js";
import { asTrimmedString, parseRecord, parseString } from "../../../shared/runtime-guards.js";
import { buildConditionalAuditLogStatement } from "../../audit.js";
import { buildTranscriptFtsStatement, parseTranscriptSearchRow } from "../../compaction.js";
import { readBatchRows } from "../../d1-rows.js";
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
  parseOptionalJsonRecord,
  runWithOptionalIdempotency,
} from "./workspace-helpers.js";
import { handleGetThreadDetail } from "./threads-detail.js";

const MAX_STARTER_ID_LENGTH = 128;

function parseThreadIdRow(value: unknown): { readonly id: string } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  if (id === null) return null;
  return { id };
}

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
    const rawLimit = c.req.query("limit");
    const limitParam = rawLimit !== undefined && rawLimit.trim().length > 0 ? Number(rawLimit) : 30;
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
    const parsedBody = parseOptionalJsonRecord(rawText);
    if (parsedBody.kind === "invalid") {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_JSON",
          message: "Request body must be a valid JSON object.",
          retryable: false,
        }),
      );
    }
    const body = parsedBody.kind === "ok" ? parsedBody.record : null;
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
        const starterIdText = asTrimmedString(body?.["starterId"]);
        if (starterIdText.length > MAX_STARTER_ID_LENGTH) {
          return errorEnvelope({
            requestId,
            statusCode: 400,
            responseCode: "INVALID_STARTER_ID",
            message: `Starter ID must be at most ${MAX_STARTER_ID_LENGTH} characters.`,
            retryable: false,
          });
        }
        const starterId = starterIdText || null;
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

  app.get("/api/threads/:id", handleGetThreadDetail);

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
    const updated = await auth.db
      .prepare(
        `UPDATE threads
         SET title = CASE WHEN ?1 != '' THEN ?1 ELSE title END,
             title_source = CASE WHEN ?1 != '' THEN 'manual' ELSE title_source END,
             last_activity_at = ?2,
             expires_at = ?3
         WHERE id = ?4 AND user_id = ?5 AND expires_at > ?2
         RETURNING title`,
      )
      .bind(title, now, now + THIRTY_DAYS_MS, threadId, auth.session.userId)
      .first<{ title: string }>();

    if (updated === null) {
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

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { id: threadId, updated: true, title: updated.title },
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
    const [deleteRes] = await auth.db.batch([
      auth.db
        .prepare(`DELETE FROM threads WHERE id = ?1 AND user_id = ?2`)
        .bind(threadId, auth.session.userId),
      buildConditionalAuditLogStatement(auth.db, {
        scope: "user",
        actorUserId: auth.session.userId,
        actorRole: auth.session.effectiveRole,
        actorDisplay: auth.session.displayName,
        action: "thread.delete",
        resourceType: "thread",
        resourceId: threadId,
        summary: "Deleted learning thread.",
        requestId,
      }),
    ]);
    if ((deleteRes?.meta.changes ?? 0) === 0) {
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
    const q = c.req.query("q") ?? "";
    const ownedStmt = auth.db
      .prepare(`SELECT id FROM threads WHERE id = ?1 AND user_id = ?2 AND expires_at > ?3 LIMIT 1`)
      .bind(threadId, auth.session.userId, Date.now());
    const ftsStmt = buildTranscriptFtsStatement(auth.db, threadId, q, 15);
    if (ftsStmt === null) {
      const owned = await ownedStmt.first<{ id: string }>();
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
      return jsonResponse(
        requestId,
        okEnvelope({
          requestId,
          data: [],
          message: "Transcript search completed.",
        }),
      );
    }

    const [ownedBatch, ftsBatch] = await auth.db.batch([ownedStmt, ftsStmt]);
    const ownedRows = readBatchRows(ownedBatch, parseThreadIdRow);
    if (ownedRows.length === 0) {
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
    const hits = readBatchRows(ftsBatch, parseTranscriptSearchRow);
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
