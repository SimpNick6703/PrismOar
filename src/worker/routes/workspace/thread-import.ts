import type { Hono } from "hono";
import { errorEnvelope, okEnvelope, type ApiEnvelope } from "../../../shared/api-envelope.js";
import { normalizeLearningMode } from "../../../shared/modes/mode-ids.js";
import { asTrimmedString, parseRecord } from "../../../shared/runtime-guards.js";
import { estimateTokens } from "../../compaction.js";
import { sha256Hex } from "../../crypto.js";
import type { AppEnv } from "../../env.js";
import {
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
} from "./workspace-helpers.js";

const IMPORT_INSERT_CHUNK_SIZE = 16;

export interface NormalizedImportMessage {
  readonly id: string;
  readonly threadId: string;
  readonly role: "user" | "assistant";
  readonly contentText: string;
  readonly tokenEstimate: number;
  readonly createdAt: number;
}

/**
 * Builds chunked multi-row INSERT INTO messages statements staying within the 100-parameter D1 limit.
 */
export function buildChunkedMessageInsertStatements(
  db: D1Database,
  messages: readonly NormalizedImportMessage[],
  chunkSize = IMPORT_INSERT_CHUNK_SIZE,
): D1PreparedStatement[] {
  const safeChunkSize = Math.max(1, Math.min(IMPORT_INSERT_CHUNK_SIZE, Math.floor(chunkSize)));
  const stmts: D1PreparedStatement[] = [];
  for (let start = 0; start < messages.length; start += safeChunkSize) {
    const chunk = messages.slice(start, start + safeChunkSize);
    const placeholders: string[] = [];
    const params: Array<string | number> = [];
    chunk.forEach((msg, rowIdx) => {
      const base = rowIdx * 6;
      placeholders.push(
        `(?${base + 1}, ?${base + 2}, ?${base + 3}, ?${base + 4}, ?${base + 5}, ?${base + 6})`,
      );
      params.push(msg.id, msg.threadId, msg.role, msg.contentText, msg.tokenEstimate, msg.createdAt);
    });
    stmts.push(
      db
        .prepare(
          `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
           VALUES ${placeholders.join(", ")}`,
        )
        .bind(...params),
    );
  }
  return stmts;
}

/**
 * Registers the workspace JSON thread import route.
 */
export function registerWorkspaceThreadImportRoute(
  app: Hono<{ Bindings: AppEnv; Variables: AppVariables }>,
): void {
  app.post("/api/threads/import-json", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    const bounded = await readBoundedText(c, 512_000);
    if (!bounded.ok) {
      return bounded.response;
    }
    const rawText = bounded.text;
    return runWithOptionalIdempotency(
      c,
      auth.db,
      auth.session.userId,
      "thread.import",
      rawText,
      async (): Promise<ApiEnvelope<unknown>> => {
        if (rawText.length === 0 || rawText.length > 512_000) {
          return errorEnvelope({
            requestId,
            statusCode: 400,
            responseCode: "INVALID_IMPORT_SIZE",
            message: "Import JSON must be between 1 and 512000 characters.",
            retryable: false,
          });
        }
        const parsed = parseJsonRecord(rawText);
        const title = sanitizeManualTitle(asTrimmedString(parsed?.["title"]), 80) || "Imported thread";
        const mode = normalizeLearningMode(asTrimmedString(parsed?.["mode"]));
        const rawMessages = Array.isArray(parsed?.["messages"]) ? parsed["messages"] : [];
        if (rawMessages.length === 0 || rawMessages.length > 200) {
          return errorEnvelope({
            requestId,
            statusCode: 400,
            responseCode: "INVALID_IMPORT_MESSAGES",
            message: "Import must contain 1 to 200 messages.",
            retryable: false,
          });
        }
        const importHash = await sha256Hex(rawText);
        const now = Date.now();
        const existing = await auth.db
          .prepare(`SELECT id FROM threads WHERE user_id = ?1 AND import_hash = ?2 AND expires_at > ?3`)
          .bind(auth.session.userId, importHash, now)
          .first<{ id: string }>();
        if (existing !== null) {
          return okEnvelope({
            requestId,
            data: { id: existing.id, deduplicated: true },
            message: "Thread was already imported.",
          });
        }
        const threadId = `thr_${crypto.randomUUID()}`;
        const stmts: D1PreparedStatement[] = [
          auth.db
            .prepare(
              `INSERT INTO threads (id, user_id, title, title_source, mode, import_hash, last_activity_at, expires_at, created_at)
               VALUES (?1, ?2, ?3, 'manual', ?4, ?5, ?6, ?7, ?8)`,
            )
            .bind(threadId, auth.session.userId, title, mode, importHash, now, now + THIRTY_DAYS_MS, now),
        ];
        const normalizedMessages: NormalizedImportMessage[] = [];
        rawMessages.forEach((item, idx) => {
          const rec = parseRecord(item);
          const role: "user" | "assistant" = rec?.["role"] === "assistant" ? "assistant" : "user";
          const content = typeof rec?.["contentText"] === "string" ? rec["contentText"] : "";
          if (content.length > 0) {
            const slicedContent = content.slice(0, 16_000);
            normalizedMessages.push({
              id: `msg_${crypto.randomUUID()}`,
              threadId,
              role,
              contentText: slicedContent,
              tokenEstimate: estimateTokens(slicedContent),
              createdAt: now + idx,
            });
          }
        });
        if (normalizedMessages.length === 0) {
          return errorEnvelope({
            requestId,
            statusCode: 400,
            responseCode: "INVALID_IMPORT_MESSAGES",
            message: "Import must contain at least 1 message with non-empty text.",
            retryable: false,
          });
        }
        stmts.push(...buildChunkedMessageInsertStatements(auth.db, normalizedMessages));
        await auth.db.batch(stmts);
        return okEnvelope({
          requestId,
          statusCode: 201,
          data: { id: threadId, deduplicated: false },
          message: "Thread imported.",
        });
      },
    );
  });
}
