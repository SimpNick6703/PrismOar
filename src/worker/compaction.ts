import {
  parseFiniteNumber,
  parseRecord,
  parseString,
} from "../shared/runtime-guards.js";
import {
  createChatCompletion,
  type ChatUsage,
  type OpenAiCompatConfig,
} from "./providers/ai/openai-compat.js";
import { renderPromptTemplate } from "./prompts.js";
import {
  buildRecentUncompactedMessagesStatement,
  readRecentUncompactedMessagesFromBatch,
  type RecentMessageRow,
} from "./recent-messages.js";

const ABSOLUTE_COMPACTION_CAP_TOKENS = 600_000;
const CONTEXT_COMPACTION_RATIO = 0.9;
const DEFAULT_FALLBACK_CONTEXT_LENGTH = 128_000;
const MAX_COMPACTION_ROWS = 50;
const MAX_COMPACTION_CHARS = 120_000;
export const MIN_CONTEXT_LENGTH = 8_192;
export const MAX_CONTEXT_LENGTH = 2_000_000;

interface CompactionAggregateRow {
  readonly cnt: number;
  readonly total_tokens: number;
}

interface CompactionMessageRow {
  readonly id: string;
  readonly role: string;
  readonly content_text: string;
  readonly token_estimate: number;
  readonly created_at: number;
}

export interface TranscriptSearchHit {
  readonly messageId: string;
  readonly role: string;
  readonly snippet: string;
  readonly createdAt: number;
  readonly rank: number;
}

export type CompactionRefreshedMessage = RecentMessageRow;

export interface CompactionResult {
  readonly compacted: boolean;
  readonly compactionId?: string | undefined;
  readonly summaryMarkdown?: string | undefined;
  readonly coveredMessageCount: number;
  readonly sourceTokenEstimate: number;
  readonly usage?: ChatUsage | undefined;
  readonly refreshedMessages?: readonly CompactionRefreshedMessage[] | undefined;
}

/**
 * Estimates token count conservatively using a 4-chars-per-token heuristic.
 *
 * Example:
 * ```ts
 * estimateTokens("hello world!"); // 3
 * ```
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  return Math.ceil(text.length / 4);
}

/**
 * Computes the active-model compaction threshold: min(floor(0.90 * clampedContextLength), 600_000).
 *
 * Example:
 * ```ts
 * computeCompactionThreshold(128_000); // 115200
 * ```
 */
export function computeCompactionThreshold(contextLength: number): number {
  const effectiveContext =
    Number.isFinite(contextLength) && contextLength > 0
      ? Math.min(MAX_CONTEXT_LENGTH, Math.max(MIN_CONTEXT_LENGTH, Math.floor(contextLength)))
      : DEFAULT_FALLBACK_CONTEXT_LENGTH;
  return Math.min(Math.floor(effectiveContext * CONTEXT_COMPACTION_RATIO), ABSOLUTE_COMPACTION_CAP_TOKENS);
}

/**
 * Returns true only when sending a user prompt pushes the thread at or above threshold.
 */
export function shouldCompactOnPromptSend(currentTokens: number, contextLength: number): boolean {
  if (!Number.isFinite(currentTokens) || currentTokens <= 0) {
    return false;
  }
  return currentTokens >= computeCompactionThreshold(contextLength);
}

/**
 * Sanitizes free-text input into quoted FTS5 terms so special operators cannot fail MATCH.
 *
 * Example:
 * ```ts
 * sanitizeFtsQuery('worker "1102" OR cpu*'); // '"worker" "1102" "OR" "cpu"'
 * ```
 */
export function sanitizeFtsQuery(rawQuery: string): string {
  const tokens = rawQuery
    .split(/[^a-zA-Z0-9_]+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0)
    .slice(0, 12);

  return tokens.map((token) => `"${token}"`).join(" ");
}

/**
 * Builds a thread-scoped FTS5 MATCH expression by quoting the thread identifier
 * and constraining content_text to sanitized search terms.
 */
export function buildThreadScopedFtsQuery(threadId: string, rawQuery: string): string {
  const safeQuery = sanitizeFtsQuery(rawQuery);
  const cleanedThreadId = threadId.replaceAll('"', "").trim();
  if (safeQuery.length === 0 || cleanedThreadId.length === 0) {
    return "";
  }
  return `thread_id:"${cleanedThreadId}" AND content_text:(${safeQuery})`;
}

/**
 * Runtime parser for FTS5 transcript search rows returned by D1 queries and db.batch().
 */
export function parseTranscriptSearchRow(value: unknown): TranscriptSearchHit | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const messageId = parseString(rec["message_id"]);
  const role = parseString(rec["role"]);
  const snippet = parseString(rec["snippet"]);
  const createdAt = parseFiniteNumber(rec["created_at"]);
  const rank = parseFiniteNumber(rec["rank"]);
  if (
    messageId === null ||
    role === null ||
    snippet === null ||
    createdAt === null ||
    rank === null
  ) {
    return null;
  }
  return {
    messageId,
    role,
    snippet,
    createdAt,
    rank,
  };
}

/**
 * Prepares a bounded thread-scoped FTS5 transcript search statement for standalone or db.batch() use.
 * Returns null when the sanitized query is empty.
 */
export function buildTranscriptFtsStatement(
  db: D1Database,
  threadId: string,
  rawQuery: string,
  limit = 10,
): D1PreparedStatement | null {
  const scopedQuery = buildThreadScopedFtsQuery(threadId, rawQuery);
  if (scopedQuery.length === 0) {
    return null;
  }
  const safeLimit = Math.max(1, Math.min(25, Math.floor(limit)));
  return db
    .prepare(
      `SELECT m.id AS message_id, m.role, snippet(messages_fts, 0, '[', ']', '...', 18) AS snippet,
              m.created_at, bm25(messages_fts, 1.0, 0.0) AS rank
       FROM messages_fts
       JOIN messages m ON m.rowid = messages_fts.rowid
       WHERE messages_fts MATCH ?1 AND m.thread_id = ?2
       ORDER BY rank
       LIMIT ?3`,
    )
    .bind(scopedQuery, threadId, safeLimit);
}

/**
 * Searches archived/full thread messages via SQLite FTS5 BM25 ranking.
 */
export async function searchTranscriptFts(
  db: D1Database,
  threadId: string,
  rawQuery: string,
  limit = 10,
): Promise<TranscriptSearchHit[]> {
  const stmt = buildTranscriptFtsStatement(db, threadId, rawQuery, limit);
  if (stmt === null) {
    return [];
  }
  const rows = await stmt.all<unknown>();
  const hits: TranscriptSearchHit[] = [];
  for (const rawRow of rows.results ?? []) {
    const parsed = parseTranscriptSearchRow(rawRow);
    if (parsed !== null) {
      hits.push(parsed);
    }
  }
  return hits;
}

export const COMPACTION_PRECHECK_SQL = `SELECT COUNT(*) AS cnt,
       COALESCE(SUM(CASE WHEN token_estimate > 0 THEN token_estimate ELSE (LENGTH(content_text) + 3) / 4 END), 0) AS total_tokens
FROM messages
WHERE thread_id = ?1 AND compaction_id IS NULL`;

export interface CompactionPrecheck {
  readonly messageCount: number;
  readonly totalTokens: number;
  readonly includeRefreshedMessages?: boolean | undefined;
}

/**
 * Compacts older uncompacted messages using the currently selected model when triggered on send.
 */
export async function runCompactionIfNeeded(
  db: D1Database,
  config: OpenAiCompatConfig,
  model: string,
  contextLength: number,
  threadId: string,
  promptTemplateMd: string,
  nowMs = Date.now(),
  fetchImpl: typeof fetch = fetch,
  precheck?: CompactionPrecheck,
): Promise<CompactionResult> {
  let messageCount: number;
  let totalTokens: number;
  if (
    precheck !== undefined &&
    Number.isFinite(precheck.messageCount) &&
    Number.isFinite(precheck.totalTokens)
  ) {
    messageCount = precheck.messageCount;
    totalTokens = precheck.totalTokens;
  } else {
    const agg = await db
      .prepare(COMPACTION_PRECHECK_SQL)
      .bind(threadId)
      .first<CompactionAggregateRow>();
    messageCount = Number(agg?.cnt ?? 0);
    totalTokens = Number(agg?.total_tokens ?? 0);
  }

  if (messageCount < 4 || !shouldCompactOnPromptSend(totalTokens, contextLength)) {
    return {
      compacted: false,
      coveredMessageCount: 0,
      sourceTokenEstimate: totalTokens,
    };
  }

  const cutoff = Math.min(MAX_COMPACTION_ROWS, Math.max(1, Math.floor(messageCount * 0.7)));
  const rows = await db
    .prepare(
      `SELECT id, role, content_text, token_estimate, created_at
       FROM messages
       WHERE thread_id = ?1 AND compaction_id IS NULL
       ORDER BY created_at ASC, id ASC
       LIMIT ?2`,
    )
    .bind(threadId, cutoff)
    .all<CompactionMessageRow>();

  const fetched = rows.results ?? [];
  if (fetched.length === 0) {
    return {
      compacted: false,
      coveredMessageCount: 0,
      sourceTokenEstimate: totalTokens,
    };
  }

  const toCompact: CompactionMessageRow[] = [];
  const chunkParts: string[] = [];
  let charCount = 0;
  for (const msg of fetched) {
    const formatted = `[${msg.role}] ${msg.content_text}`;
    const nextLen = charCount + (chunkParts.length > 0 ? 2 : 0) + formatted.length;
    if (toCompact.length > 0 && nextLen > MAX_COMPACTION_CHARS) {
      break;
    }
    toCompact.push(msg);
    chunkParts.push(formatted);
    charCount = nextLen;
  }

  const chunkText = chunkParts.join("\n\n");
  const lastCompacted = toCompact[toCompact.length - 1];
  if (lastCompacted === undefined) {
    return {
      compacted: false,
      coveredMessageCount: 0,
      sourceTokenEstimate: totalTokens,
    };
  }

  const promptText = renderPromptTemplate(
    promptTemplateMd,
    { transcript_chunk: chunkText },
    ["transcript_chunk"],
  );

  const completion = await createChatCompletion(
    config,
    {
      model,
      messages: [{ role: "user", content: promptText }],
      temperature: 0.2,
      maxTokens: 1024,
    },
    fetchImpl,
  );

  const compactionId = `cmp_${crypto.randomUUID()}`;
  const sourceTokenEstimate = toCompact.reduce(
    (sum, msg) => sum + (msg.token_estimate > 0 ? msg.token_estimate : estimateTokens(msg.content_text)),
    0,
  );

  const includeRefreshedMessages = precheck?.includeRefreshedMessages === true;
  const commitStmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO compactions (id, thread_id, summary_markdown, covered_message_count, source_token_estimate, model_used, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
      )
      .bind(compactionId, threadId, completion.content, toCompact.length, sourceTokenEstimate, model, nowMs),
    db
      .prepare("UPDATE threads SET active_compaction_id = ?1 WHERE id = ?2")
      .bind(compactionId, threadId),
    db
      .prepare(
        `UPDATE messages
         SET compaction_id = ?1
         WHERE thread_id = ?2
           AND compaction_id IS NULL
           AND (created_at < ?3 OR (created_at = ?3 AND id <= ?4))`,
      )
      .bind(compactionId, threadId, lastCompacted.created_at, lastCompacted.id),
  ];
  if (includeRefreshedMessages) {
    commitStmts.push(buildRecentUncompactedMessagesStatement(db, threadId));
  }

  const batchResults = await db.batch(commitStmts);
  const refreshedMessages = includeRefreshedMessages
    ? readRecentUncompactedMessagesFromBatch(batchResults[3])
    : undefined;

  return {
    compacted: true,
    compactionId,
    summaryMarkdown: completion.content,
    coveredMessageCount: toCompact.length,
    sourceTokenEstimate,
    usage: completion.usage,
    ...(refreshedMessages !== undefined ? { refreshedMessages } : {}),
  };
}
