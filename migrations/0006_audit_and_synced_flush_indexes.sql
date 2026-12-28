-- PrismOar D1 Migration 0006: Composite user audit index and partial synced flush indexes
-- Replaces idx_audit_actor_created with a scope-leading composite index for user audit log queries,
-- and adds partial WHERE synced_seq IS NOT NULL indexes for hourly archive-flush maintenance deletes.

CREATE INDEX IF NOT EXISTS idx_audit_scope_actor_created
  ON audit_logs(scope, actor_user_id, created_at DESC);

DROP INDEX IF EXISTS idx_audit_actor_created;

CREATE INDEX IF NOT EXISTS idx_req_logs_synced_created
  ON request_logs(created_at)
  WHERE synced_seq IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_telemetry_events_synced_created
  ON telemetry_events(created_at)
  WHERE synced_seq IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_audit_logs_synced_created
  ON audit_logs(created_at)
  WHERE synced_seq IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_threads_synced_expiry
  ON threads(expires_at)
  WHERE synced_seq IS NOT NULL;
