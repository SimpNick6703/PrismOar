import type { ArchiveSink, WalOutboxRow } from "./archive/archive-sink.js";

const BASE_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 300_000;
const DAY_MS = 86_400_000;

/**
 * Computes exponential retry backoff starting at 5 seconds, capped at 5 minutes.
 */
export function computeBackoffMs(attempts: number): number {
  const safeAttempts = Math.max(0, Math.min(16, Math.floor(attempts)));
  return Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, safeAttempts));
}

export interface MaintenanceSummary {
  readonly walSyncedCount: number;
  readonly flushedRows: number;
  readonly expiredReposHandled: number;
  readonly error?: string | undefined;
}

/**
 * Pushes up to batchSize unsynced WAL outbox rows to the configured ArchiveSink.
 * Updates wal_sync_state ONLY after the sink acknowledges receipt.
 */
export async function syncWalBatch(
  db: D1Database,
  sink: ArchiveSink,
  batchSize = 50,
  nowMs = Date.now(),
): Promise<{ readonly syncedCount: number; readonly error?: string | undefined }> {
  const safeBatch = Math.max(1, Math.min(100, Math.floor(batchSize)));
  const pending = await db
    .prepare(
      `SELECT seq, table_name, row_pk, op, payload_json, created_at
       FROM wal_outbox
       WHERE synced_at IS NULL
       ORDER BY seq ASC
       LIMIT ?1`,
    )
    .bind(safeBatch)
    .all<{
      seq: number;
      table_name: string;
      row_pk: string;
      op: "UPSERT" | "DELETE";
      payload_json: string;
      created_at: number;
    }>();

  const rows: WalOutboxRow[] = (pending.results ?? []).map((r) => ({
    seq: r.seq,
    tableName: r.table_name,
    rowPk: r.row_pk,
    op: r.op,
    payloadJson: r.payload_json,
    createdAt: r.created_at,
  }));

  if (rows.length === 0) {
    return { syncedCount: 0 };
  }

  const pushResult = await sink.pushBatch(rows);
  if (!pushResult.ok || pushResult.syncedUpToSeq === undefined) {
    const errMsg = (pushResult.error ?? "Unknown sync error").slice(0, 300);
    await db.batch([
      db
        .prepare(
          `UPDATE wal_outbox
           SET sync_attempts = sync_attempts + 1, last_error = ?1
           WHERE synced_at IS NULL AND seq <= ?2`,
        )
        .bind(errMsg, rows[rows.length - 1]?.seq ?? 0),
      db
        .prepare(
          `UPDATE wal_sync_state
           SET last_attempt_at = ?1, last_error = ?2
           WHERE id = 1`,
        )
        .bind(nowMs, errMsg),
    ]);
    return { syncedCount: 0, error: errMsg };
  }

  const upToSeq = pushResult.syncedUpToSeq;
  await db.batch([
    db
      .prepare(`UPDATE wal_outbox SET synced_at = ?1, last_error = NULL WHERE synced_at IS NULL AND seq <= ?2`)
      .bind(nowMs, upToSeq),
    db
      .prepare(
        `UPDATE wal_sync_state
         SET last_synced_seq = MAX(last_synced_seq, ?1), last_success_at = ?2, last_attempt_at = ?2, last_error = NULL
         WHERE id = 1`,
      )
      .bind(upToSeq, nowMs),
  ]);
  return { syncedCount: rows.length };
}

const EXPIRED_RESERVATION_BATCH_LIMIT = 50;
const DEFAULT_MAINTENANCE_BATCH_LIMIT = 500;
const MAX_MAINTENANCE_BATCH_LIMIT = 1_000;
const MAX_THREAD_FLUSH_BATCH_LIMIT = 50;

function clampBatchLimit(limit: number, maxLimit = MAX_MAINTENANCE_BATCH_LIMIT): number {
  if (!Number.isFinite(limit)) {
    return Math.min(DEFAULT_MAINTENANCE_BATCH_LIMIT, maxLimit);
  }
  return Math.max(1, Math.min(maxLimit, Math.floor(limit)));
}

/**
 * Cleans expired short-lived auth states, sessions, 15d BYOK keys, idempotency keys,
 * and stale credit reservations in bounded batches per Cron tick while reclaiming
 * reserved_inr on credit_balances atomically.
 */
export async function expireTransientRecords(
  db: D1Database,
  nowMs = Date.now(),
  batchLimit = DEFAULT_MAINTENANCE_BATCH_LIMIT,
): Promise<void> {
  const safeLimit = clampBatchLimit(batchLimit);
  await db.batch([
    db
      .prepare(
        `DELETE FROM oauth_states
         WHERE state_hash IN (
           SELECT state_hash FROM oauth_states WHERE expires_at <= ?1 LIMIT ?2
         )`,
      )
      .bind(nowMs, safeLimit),
    db
      .prepare(
        `DELETE FROM sessions
         WHERE token_hash IN (
           SELECT token_hash FROM sessions WHERE expires_at <= ?1 LIMIT ?2
         )`,
      )
      .bind(nowMs, safeLimit),
    db
      .prepare(
        `DELETE FROM byok_credentials
         WHERE user_id IN (
           SELECT user_id FROM byok_credentials WHERE expires_at <= ?1 LIMIT ?2
         )`,
      )
      .bind(nowMs, safeLimit),
    db
      .prepare(
        `DELETE FROM idempotency_keys
         WHERE rowid IN (
           SELECT rowid FROM idempotency_keys WHERE expires_at <= ?1 LIMIT ?2
         )`,
      )
      .bind(nowMs, safeLimit),
    db
      .prepare(
        `DELETE FROM doc_intel_jobs
         WHERE rowid IN (
           SELECT rowid FROM doc_intel_jobs WHERE expires_at <= ?1 LIMIT ?2
         )`,
      )
      .bind(nowMs, safeLimit),
  ]);

  const expiredRes = await db
    .prepare(
      `SELECT id, user_id, usage_date, estimated_inr
       FROM credit_reservations
       WHERE status = 'reserved' AND expires_at <= ?1
       ORDER BY expires_at ASC
       LIMIT ?2`,
    )
    .bind(nowMs, EXPIRED_RESERVATION_BATCH_LIMIT)
    .all<{
      id: string;
      user_id: string;
      usage_date: string;
      estimated_inr: number;
    }>();

  const rows = expiredRes.results ?? [];
  if (rows.length === 0) {
    return;
  }

  const releaseBatch: D1PreparedStatement[] = [];
  for (const row of rows) {
    const est = Number.isFinite(row.estimated_inr) && row.estimated_inr > 0 ? row.estimated_inr : 0;
    if (est > 0) {
      releaseBatch.push(
        db
          .prepare(
            `UPDATE credit_balances
             SET reserved_inr = ROUND(MAX(0, reserved_inr - ?1), 4),
                 updated_at = ?2
             WHERE user_id = ?3
               AND usage_date = ?4
               AND EXISTS (
                 SELECT 1 FROM credit_reservations
                 WHERE id = ?5 AND status = 'reserved'
               )`,
          )
          .bind(est, nowMs, row.user_id, row.usage_date, row.id),
      );
    }
    releaseBatch.push(
      db
        .prepare(`UPDATE credit_reservations SET status = 'released' WHERE id = ?1 AND status = 'reserved'`)
        .bind(row.id),
    );
  }

  await db.batch(releaseBatch);
}

/**
 * Conditionally flushes aged log/history rows strictly when synced_seq <= last_synced_seq,
 * and purges expired threads in bounded batches (unconditionally when archive sync is disabled,
 * or only after WAL archival when sync is enabled).
 * Live config, identity, prompt, and settings tables are never age-flushed.
 */
export async function flushAgedSyncedRows(
  db: D1Database,
  flushAfterDays = 30,
  nowMs = Date.now(),
  syncMode = "disabled",
  maxExpiredThreads = MAX_THREAD_FLUSH_BATCH_LIMIT,
  batchLimit = DEFAULT_MAINTENANCE_BATCH_LIMIT,
): Promise<number> {
  const safeDays = Math.max(15, Math.min(365, Math.floor(flushAfterDays)));
  const safeLimit = clampBatchLimit(batchLimit);
  const safeThreadLimit = clampBatchLimit(maxExpiredThreads, MAX_THREAD_FLUSH_BATCH_LIMIT);
  const cutoff = nowMs - safeDays * DAY_MS;
  let deleted = 0;

  if (syncMode === "disabled") {
    const expiredThreadsRes = await db
      .prepare(
        `DELETE FROM threads
         WHERE id IN (
           SELECT id FROM threads
           WHERE expires_at <= ?1
           ORDER BY expires_at ASC
           LIMIT ?2
         )`,
      )
      .bind(nowMs, safeThreadLimit)
      .run();
    deleted += expiredThreadsRes.meta.changes ?? 0;
  }

  const state = await db
    .prepare(`SELECT last_synced_seq FROM wal_sync_state WHERE id = 1`)
    .first<{ last_synced_seq: number }>();
  const lastSeq = state?.last_synced_seq ?? 0;
  if (lastSeq <= 0) {
    return deleted;
  }

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `DELETE FROM request_logs
         WHERE request_id IN (
           SELECT request_id FROM request_logs
           WHERE created_at < ?1 AND synced_seq IS NOT NULL AND synced_seq <= ?2
           LIMIT ?3
         )`,
      )
      .bind(cutoff, lastSeq, safeLimit),
    db
      .prepare(
        `DELETE FROM telemetry_events
         WHERE id IN (
           SELECT id FROM telemetry_events
           WHERE created_at < ?1 AND synced_seq IS NOT NULL AND synced_seq <= ?2
           LIMIT ?3
         )`,
      )
      .bind(cutoff, lastSeq, safeLimit),
    db
      .prepare(
        `DELETE FROM audit_logs
         WHERE id IN (
           SELECT id FROM audit_logs
           WHERE created_at < ?1 AND synced_seq IS NOT NULL AND synced_seq <= ?2
           LIMIT ?3
         )`,
      )
      .bind(cutoff, lastSeq, safeLimit),
  ];

  if (syncMode !== "disabled") {
    stmts.push(
      db
        .prepare(
          `DELETE FROM threads
           WHERE id IN (
             SELECT id FROM threads
             WHERE expires_at <= ?1 AND synced_seq IS NOT NULL AND synced_seq <= ?2
             ORDER BY expires_at ASC
             LIMIT ?3
           )`,
        )
        .bind(nowMs, lastSeq, safeThreadLimit),
    );
  }

  const results = await db.batch(stmts);
  return deleted + results.reduce((sum, res) => sum + (res.meta.changes ?? 0), 0);
}

/**
 * Marks up to maxDeletes expired 24h exported_repos rows per Cron run in a single UPDATE.
 */
export async function expireExportedRepos(
  db: D1Database,
  maxDeletes = 20,
  nowMs = Date.now(),
): Promise<number> {
  const safeMax = Math.max(1, Math.min(20, Math.floor(maxDeletes)));
  const rows = await db
    .prepare(
      `SELECT repo_name FROM exported_repos
       WHERE status IN ('pending_push', 'active') AND expires_at <= ?1
       ORDER BY expires_at ASC
       LIMIT ?2`,
    )
    .bind(nowMs, safeMax)
    .all<{ repo_name: string }>();

  const names = (rows.results ?? []).map((r) => r.repo_name);
  if (names.length === 0) {
    return 0;
  }
  const placeholders = names.map((_, idx) => `?${idx + 1}`).join(", ");
  await db
    .prepare(`UPDATE exported_repos SET status = 'expired' WHERE repo_name IN (${placeholders})`)
    .bind(...names)
    .run();
  return names.length;
}
