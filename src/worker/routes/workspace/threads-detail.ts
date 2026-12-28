import { errorEnvelope, okEnvelope } from "../../../shared/api-envelope.js";
import {
  isNullableNumber,
  isNullableString,
  parseFiniteNumber,
  parseRecord,
  parseString,
} from "../../../shared/runtime-guards.js";
import { readBatchRows } from "../../d1-rows.js";
import { jsonResponse, requireSession, type AppContext } from "../../http-utils.js";

export interface JoinedThreadRow {
  readonly id: string;
  readonly title: string;
  readonly title_source: string;
  readonly mode: string;
  readonly starter_id: string | null;
  readonly graph_state_json: string | null;
  readonly active_compaction_id: string | null;
  readonly last_export_hash: string | null;
  readonly last_activity_at: number;
  readonly expires_at: number;
  readonly created_at: number;
  readonly compaction_id: string | null;
  readonly compaction_summary_markdown: string | null;
  readonly compaction_covered_message_count: number | null;
  readonly compaction_model_used: string | null;
  readonly compaction_created_at: number | null;
}

export interface MessageRow {
  readonly id: string;
  readonly role: string;
  readonly content_text: string;
  readonly token_estimate: number;
  readonly compaction_id: string | null;
  readonly created_at: number;
}

export function parseJoinedThreadRow(value: unknown): JoinedThreadRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const title = parseString(rec["title"]);
  const titleSource = parseString(rec["title_source"]);
  const mode = parseString(rec["mode"]);
  const starterId = rec["starter_id"];
  const graphStateJson = rec["graph_state_json"];
  const activeCompactionId = rec["active_compaction_id"];
  const lastExportHash = rec["last_export_hash"];
  const lastActivityAt = parseFiniteNumber(rec["last_activity_at"]);
  const expiresAt = parseFiniteNumber(rec["expires_at"]);
  const createdAt = parseFiniteNumber(rec["created_at"]);
  const compactionId = rec["compaction_id"];
  const compactionSummaryMarkdown = rec["compaction_summary_markdown"];
  const compactionCoveredMessageCount = rec["compaction_covered_message_count"];
  const compactionModelUsed = rec["compaction_model_used"];
  const compactionCreatedAt = rec["compaction_created_at"];

  if (
    id === null ||
    title === null ||
    titleSource === null ||
    mode === null ||
    !isNullableString(starterId) ||
    !isNullableString(graphStateJson) ||
    !isNullableString(activeCompactionId) ||
    !isNullableString(lastExportHash) ||
    lastActivityAt === null ||
    expiresAt === null ||
    createdAt === null ||
    !isNullableString(compactionId) ||
    !isNullableString(compactionSummaryMarkdown) ||
    !isNullableNumber(compactionCoveredMessageCount) ||
    !isNullableString(compactionModelUsed) ||
    !isNullableNumber(compactionCreatedAt)
  ) {
    return null;
  }

  return {
    id,
    title,
    title_source: titleSource,
    mode,
    starter_id: starterId,
    graph_state_json: graphStateJson,
    active_compaction_id: activeCompactionId,
    last_export_hash: lastExportHash,
    last_activity_at: lastActivityAt,
    expires_at: expiresAt,
    created_at: createdAt,
    compaction_id: compactionId,
    compaction_summary_markdown: compactionSummaryMarkdown,
    compaction_covered_message_count: compactionCoveredMessageCount,
    compaction_model_used: compactionModelUsed,
    compaction_created_at: compactionCreatedAt,
  };
}

export function parseMessageRow(value: unknown): MessageRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const role = parseString(rec["role"]);
  const contentText = parseString(rec["content_text"]);
  const tokenEstimate = parseFiniteNumber(rec["token_estimate"]);
  const compactionId = rec["compaction_id"];
  const createdAt = parseFiniteNumber(rec["created_at"]);

  if (
    id === null ||
    role === null ||
    contentText === null ||
    tokenEstimate === null ||
    !isNullableString(compactionId) ||
    createdAt === null
  ) {
    return null;
  }

  return {
    id,
    role,
    content_text: contentText,
    token_estimate: tokenEstimate,
    compaction_id: compactionId,
    created_at: createdAt,
  };
}

/**
 * Handles GET /api/threads/:id with batched thread+compaction+messages reads and cursor pagination.
 */
export async function handleGetThreadDetail(c: AppContext): Promise<Response> {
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

  const threadRows = readBatchRows(batchResults[0], parseJoinedThreadRow);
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

  const rawMessages = readBatchRows(batchResults[1], parseMessageRow);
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
}
