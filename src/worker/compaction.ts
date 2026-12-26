import {
  createChatCompletion,
  type ChatUsage,
  type OpenAiCompatConfig,
} from "./providers/ai/openai-compat.js";
import { renderPromptTemplate } from "./prompts.js";

const ABSOLUTE_COMPACTION_CAP_TOKENS = 600_000;
const CONTEXT_COMPACTION_RATIO = 0.9;
const DEFAULT_FALLBACK_CONTEXT_LENGTH = 128_000;
export const MIN_CONTEXT_LENGTH = 8_192;
export const MAX_CONTEXT_LENGTH = 2_000_000;

export interface TranscriptSearchHit {
  readonly messageId: string;
  readonly role: string;
  readonly snippet: string;
  readonly createdAt: number;
  readonly rank: number;
}

export interface CompactionResult {
  readonly compacted: boolean;
  readonly compactionId?: string | undefined;
  readonly summaryMarkdown?: string | undefined;
  readonly coveredMessageCount: number;
  readonly sourceTokenEstimate: number;
  readonly usage?: ChatUsage | undefined;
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
 * Searches archived/full thread messages via SQLite FTS5 BM25 ranking.
 */
export async function searchTranscriptFts(
  db: D1Database,
  threadId: string,
  rawQuery: string,
  limit = 10,
): Promise<TranscriptSearchHit[]> {
  const scopedQuery = buildThreadScopedFtsQuery(threadId, rawQuery);
  if (scopedQuery.length === 0) {
    return [];
  }
  const safeLimit = Math.max(1, Math.min(25, Math.floor(limit)));
  const rows = await db
    .prepare(
      `SELECT m.id AS message_id, m.role, snippet(messages_fts, 0, '[', ']', '...', 18) AS snippet,
              m.created_at, bm25(messages_fts, 1.0, 0.0) AS rank
       FROM messages_fts
       JOIN messages m ON m.rowid = messages_fts.rowid
       WHERE messages_fts MATCH ?1 AND m.thread_id = ?2
       ORDER BY rank
       LIMIT ?3`,
    )
    .bind(scopedQuery, threadId, safeLimit)
    .all<{
      message_id: string;
      role: string;
      snippet: string;
      created_at: number;
      rank: number;
    }>();

  return (rows.results ?? []).map((row) => ({
    messageId: row.message_id,
    role: row.role,
    snippet: row.snippet,
    createdAt: row.created_at,
    rank: row.rank,
  }));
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
): Promise<CompactionResult> {
  const rows = await db
    .prepare(
      `SELECT id, role, content_text, token_estimate
       FROM messages
       WHERE thread_id = ?1 AND compaction_id IS NULL
       ORDER BY created_at ASC`,
    )
    .bind(threadId)
    .all<{ id: string; role: string; content_text: string; token_estimate: number }>();

  const messages = rows.results ?? [];
  const totalTokens = messages.reduce(
    (sum, msg) => sum + (msg.token_estimate > 0 ? msg.token_estimate : estimateTokens(msg.content_text)),
    0,
  );

  if (!shouldCompactOnPromptSend(totalTokens, contextLength) || messages.length < 4) {
    return {
      compacted: false,
      coveredMessageCount: 0,
      sourceTokenEstimate: totalTokens,
    };
  }

  const cutoff = Math.max(1, Math.floor(messages.length * 0.7));
  const toCompact = messages.slice(0, cutoff);
  const chunkText = toCompact
    .map((msg) => `[${msg.role}] ${msg.content_text}`)
    .join("\n\n");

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

  await db.batch([
    db
      .prepare(
        `INSERT INTO compactions (id, thread_id, summary_markdown, covered_message_count, source_token_estimate, model_used, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
      )
      .bind(compactionId, threadId, completion.content, toCompact.length, sourceTokenEstimate, model, nowMs),
    db
      .prepare("UPDATE threads SET active_compaction_id = ?1 WHERE id = ?2")
      .bind(compactionId, threadId),
    ...toCompact.map((msg) =>
      db
        .prepare("UPDATE messages SET compaction_id = ?1 WHERE id = ?2")
        .bind(compactionId, msg.id),
    ),
  ]);

  return {
    compacted: true,
    compactionId,
    summaryMarkdown: completion.content,
    coveredMessageCount: toCompact.length,
    sourceTokenEstimate,
    usage: completion.usage,
  };
}
