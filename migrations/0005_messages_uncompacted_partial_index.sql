-- PrismOar D1 Migration 0005: Partial index for uncompacted thread messages
-- Eliminates full-thread scans and temporary B-tree sorts for Wave 2 precheck,
-- recent uncompacted window reads, and compaction selection/update queries.

CREATE INDEX IF NOT EXISTS idx_messages_thread_uncompacted
  ON messages(thread_id, created_at, id)
  WHERE compaction_id IS NULL;
