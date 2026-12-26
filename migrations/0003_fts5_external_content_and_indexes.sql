-- PrismOar D1 / SQLite migration 0003:
-- 1. Convert messages_fts to external-content FTS5 backed by messages(rowid)
--    with rowid-based INSERT/DELETE/UPDATE triggers and indexed thread_id.
--    Note for local SQLite operators: messages uses TEXT PRIMARY KEY, so a
--    manual VACUUM may renumber rowid values and requires running:
--    INSERT INTO messages_fts(messages_fts) VALUES ('rebuild');
-- 2. Add targeted secondary indexes for foreign-key cascades, expiry pruning,
--    and scheduled maintenance queries.

DROP TRIGGER IF EXISTS trg_messages_fts_insert;
DROP TRIGGER IF EXISTS trg_messages_fts_delete;
DROP TRIGGER IF EXISTS trg_messages_fts_update;
DROP TABLE IF EXISTS messages_fts;

CREATE VIRTUAL TABLE messages_fts USING fts5(
  content_text,
  thread_id,
  content='messages',
  content_rowid='rowid',
  tokenize='porter unicode61'
);

CREATE TRIGGER trg_messages_fts_insert
AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, content_text, thread_id)
  VALUES (NEW.rowid, NEW.content_text, NEW.thread_id);
END;

CREATE TRIGGER trg_messages_fts_delete
AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content_text, thread_id)
  VALUES ('delete', OLD.rowid, OLD.content_text, OLD.thread_id);
END;

CREATE TRIGGER trg_messages_fts_update
AFTER UPDATE OF content_text, thread_id ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content_text, thread_id)
  VALUES ('delete', OLD.rowid, OLD.content_text, OLD.thread_id);
  INSERT INTO messages_fts(rowid, content_text, thread_id)
  VALUES (NEW.rowid, NEW.content_text, NEW.thread_id);
END;

INSERT INTO messages_fts(messages_fts) VALUES ('rebuild');

-- Auth expiry and user cascade indexes.
CREATE INDEX IF NOT EXISTS idx_oauth_states_expiry ON oauth_states(expires_at);
CREATE INDEX IF NOT EXISTS idx_oauth_states_link_user ON oauth_states(link_user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);

-- Conversation foreign-key cascade indexes.
CREATE INDEX IF NOT EXISTS idx_compactions_thread ON compactions(thread_id);
CREATE INDEX IF NOT EXISTS idx_messages_compaction ON messages(compaction_id);

-- Exported repository maintenance and thread cascade indexes.
CREATE INDEX IF NOT EXISTS idx_exported_repos_status_expiry ON exported_repos(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_exported_repos_thread ON exported_repos(thread_id);

-- Telemetry foreign-key cascade and lookup/flush indexes.
CREATE INDEX IF NOT EXISTS idx_telemetry_events_user ON telemetry_events(user_id);
CREATE INDEX IF NOT EXISTS idx_telemetry_events_thread ON telemetry_events(thread_id);
CREATE INDEX IF NOT EXISTS idx_telemetry_events_request ON telemetry_events(request_id);
CREATE INDEX IF NOT EXISTS idx_telemetry_events_created ON telemetry_events(created_at DESC);

-- Audit log age-flush index.
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);
