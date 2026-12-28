export interface ExportThreadRow {
  readonly id: string;
  readonly last_export_hash: string | null;
}

export interface ActivationBatchResult {
  readonly exportChanges: number;
  readonly threadChanges: number;
}

/**
 * Loads an active (non-expired) thread owned by the given user for Git export.
 */
export async function loadActiveThreadForExport(
  db: D1Database,
  threadId: string,
  userId: string,
  now: number,
): Promise<ExportThreadRow | null> {
  return db
    .prepare(`SELECT id, last_export_hash FROM threads WHERE id = ?1 AND user_id = ?2 AND expires_at > ?3`)
    .bind(threadId, userId, now)
    .first<ExportThreadRow>();
}

/**
 * Inserts a pending Git export row only when the user is below the 24-hour export cap.
 */
export async function insertPendingExportRepo(
  db: D1Database,
  params: {
    readonly repoName: string;
    readonly userId: string;
    readonly threadId: string;
    readonly contentSha256: string;
    readonly now: number;
    readonly expiresAt: number;
    readonly windowStart: number;
    readonly maxExportsPer24h: number;
  },
): Promise<number> {
  const insertRes = await db
    .prepare(
      `INSERT INTO exported_repos (repo_name, user_id, thread_id, branch, content_sha256, status, created_at, expires_at)
       SELECT ?1, ?2, ?3, 'main', ?4, 'pending_push', ?5, ?6
       WHERE (SELECT COUNT(*) FROM exported_repos WHERE user_id = ?2 AND created_at > ?7) < ?8`,
    )
    .bind(
      params.repoName,
      params.userId,
      params.threadId,
      params.contentSha256,
      params.now,
      params.expiresAt,
      params.windowStart,
      params.maxExportsPer24h,
    )
    .run();
  return insertRes.meta.changes ?? 0;
}

/**
 * Deletes a pending_push row when Artifacts provisioning or push fails.
 */
export async function deletePendingExportRepo(
  db: D1Database,
  repoName: string,
  userId: string,
): Promise<void> {
  await db
    .prepare(`DELETE FROM exported_repos WHERE repo_name = ?1 AND user_id = ?2 AND status = 'pending_push'`)
    .bind(repoName, userId)
    .run();
}

/**
 * Finds an active pending_push export row matching the user, thread, and content hash.
 */
export async function findPendingExportRepo(
  db: D1Database,
  params: {
    readonly repoName: string;
    readonly userId: string;
    readonly threadId: string;
    readonly contentSha256: string;
    readonly now: number;
  },
): Promise<{ readonly repo_name: string } | null> {
  return db
    .prepare(
      `SELECT repo_name
       FROM exported_repos
       WHERE repo_name = ?1 AND user_id = ?2 AND thread_id = ?3
         AND content_sha256 = ?4 AND status = 'pending_push' AND expires_at > ?5`,
    )
    .bind(params.repoName, params.userId, params.threadId, params.contentSha256, params.now)
    .first<{ repo_name: string }>();
}

/**
 * Atomically activates a pending_push export and records last_export_hash on the
 * owning thread, guarding both statements on thread and export liveness.
 */
export async function activateExportedRepoBatch(
  db: D1Database,
  params: {
    readonly headSha: string;
    readonly repoName: string;
    readonly userId: string;
    readonly threadId: string;
    readonly contentSha256: string;
    readonly now: number;
  },
): Promise<ActivationBatchResult> {
  const [exportRes, threadRes] = await db.batch([
    db
      .prepare(
        `UPDATE exported_repos
         SET head_sha = ?1, status = 'active'
         WHERE repo_name = ?2 AND user_id = ?3 AND thread_id = ?4
           AND content_sha256 = ?5 AND status = 'pending_push' AND expires_at > ?6
           AND EXISTS (
             SELECT 1 FROM threads WHERE id = ?4 AND user_id = ?3 AND expires_at > ?6
           )`,
      )
      .bind(
        params.headSha,
        params.repoName,
        params.userId,
        params.threadId,
        params.contentSha256,
        params.now,
      ),
    db
      .prepare(
        `UPDATE threads
         SET last_export_hash = ?1
         WHERE id = ?2 AND user_id = ?3 AND expires_at > ?4
           AND EXISTS (
             SELECT 1 FROM exported_repos
             WHERE repo_name = ?5 AND user_id = ?3 AND thread_id = ?2
               AND content_sha256 = ?1 AND head_sha = ?6
               AND status = 'active' AND expires_at > ?4
           )`,
      )
      .bind(
        params.contentSha256,
        params.threadId,
        params.userId,
        params.now,
        params.repoName,
        params.headSha,
      ),
  ]);
  return {
    exportChanges: exportRes?.meta.changes ?? 0,
    threadChanges: threadRes?.meta.changes ?? 0,
  };
}

/**
 * Cleans up any remaining exported_repos row after a guarded activation fails and
 * checks whether the owning thread is still active to select the 404 error code.
 */
export async function cleanupFailedPrepareActivation(
  db: D1Database,
  params: {
    readonly repoName: string;
    readonly userId: string;
    readonly threadId: string;
    readonly now: number;
  },
): Promise<{ readonly threadActive: boolean }> {
  const [, threadCheck] = await db.batch([
    db
      .prepare(
        `DELETE FROM exported_repos
         WHERE repo_name = ?1 AND user_id = ?2 AND status IN ('pending_push', 'active')`,
      )
      .bind(params.repoName, params.userId),
    db
      .prepare(`SELECT id FROM threads WHERE id = ?1 AND user_id = ?2 AND expires_at > ?3`)
      .bind(params.threadId, params.userId, params.now),
  ]);
  const rows = threadCheck?.results ?? [];
  return { threadActive: rows.length > 0 };
}
