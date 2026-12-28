import { parseRecord, parseString } from "../shared/runtime-guards.js";
import { readBatchRows } from "./d1-rows.js";

export const RECENT_UNCOMPACTED_WINDOW_LIMIT = 40;

export const RECENT_UNCOMPACTED_MESSAGES_SQL = `SELECT role, content_text FROM messages
WHERE thread_id = ?1 AND compaction_id IS NULL
ORDER BY created_at DESC, id DESC LIMIT ${RECENT_UNCOMPACTED_WINDOW_LIMIT}`;

export interface RecentMessageRow {
  readonly role: string;
  readonly content_text: string;
}

function parseRecentMessageRow(value: unknown): RecentMessageRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const role = parseString(rec["role"]);
  const contentText = parseString(rec["content_text"]);
  if (role === null || contentText === null) return null;
  return { role, content_text: contentText };
}

/**
 * Builds the bounded parameterized query that scans the newest uncompacted messages
 * in descending order using idx_messages_thread_uncompacted with zero temp B-tree.
 */
export function buildRecentUncompactedMessagesStatement(
  db: D1Database,
  threadId: string,
): D1PreparedStatement {
  return db.prepare(RECENT_UNCOMPACTED_MESSAGES_SQL).bind(threadId);
}

/**
 * Parses a D1 batch result from buildRecentUncompactedMessagesStatement and reverses
 * the rows into ascending chronological order for upstream model consumption.
 */
export function readRecentUncompactedMessagesFromBatch(
  result: D1Result<unknown> | undefined,
): readonly RecentMessageRow[] {
  const rowsDesc = readBatchRows(result, parseRecentMessageRow);
  return [...rowsDesc].reverse();
}
