-- PrismOar unified D1 / SQLite schema.
-- Compatible verbatim with Cloudflare D1 and local Python SQLite tooling.

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  avatar_url TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_identities (
  provider TEXT NOT NULL,
  provider_user_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  profile_json TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (provider, provider_user_id)
);
CREATE INDEX IF NOT EXISTS idx_user_identities_user ON user_identities(user_id);

CREATE TABLE IF NOT EXISTS oauth_providers (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  authorize_url TEXT NOT NULL,
  token_url TEXT NOT NULL,
  user_info_url TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  use_pkce INTEGER NOT NULL DEFAULT 1 CHECK (use_pkce IN (0, 1)),
  profile_mapping_json TEXT NOT NULL,
  updated_by TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_allowlist (
  provider TEXT NOT NULL,
  provider_user_id TEXT NOT NULL,
  note TEXT,
  added_by TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (provider, provider_user_id)
);

CREATE TABLE IF NOT EXISTS user_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  moderation_opt_out INTEGER NOT NULL DEFAULT 0 CHECK (moderation_opt_out IN (0, 1)),
  doc_intel_provider TEXT NOT NULL DEFAULT 'sarvam',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  intent TEXT NOT NULL DEFAULT 'login' CHECK (intent IN ('login', 'link')),
  link_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  pkce_verifier TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_hash TEXT NOT NULL,
  preview_role TEXT CHECK (preview_role IN ('user')),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  description TEXT,
  updated_by TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS encrypted_secrets (
  key TEXT PRIMARY KEY,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  key_version TEXT NOT NULL,
  last4 TEXT,
  updated_by TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS prompts (
  slug TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT,
  active_version_id TEXT,
  allowed_vars_json TEXT NOT NULL DEFAULT '[]',
  updated_by TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS prompt_versions (
  id TEXT PRIMARY KEY,
  prompt_slug TEXT NOT NULL REFERENCES prompts(slug) ON DELETE CASCADE,
  version_number INTEGER NOT NULL,
  content_md TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  change_summary TEXT,
  status TEXT NOT NULL CHECK (status IN ('draft', 'published', 'archived')),
  created_by TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (prompt_slug, version_number)
);
CREATE INDEX IF NOT EXISTS idx_prompt_versions_slug ON prompt_versions(prompt_slug, version_number DESC);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  scope TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('in_progress', 'completed', 'failed_retryable')),
  status_code INTEGER,
  response_json TEXT,
  lease_until INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (scope, user_id, key)
);
CREATE INDEX IF NOT EXISTS idx_idempotency_expiry ON idempotency_keys(expires_at);

CREATE TABLE IF NOT EXISTS byok_credentials (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  key_version TEXT NOT NULL,
  plan_tier TEXT NOT NULL CHECK (plan_tier IN ('payg', 'pro', 'growth', 'business', 'custom')),
  max_output_tokens INTEGER NOT NULL,
  preferred_model TEXT,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_byok_expiry ON byok_credentials(expires_at);

CREATE TABLE IF NOT EXISTS credit_balances (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  usage_date TEXT NOT NULL,
  spent_inr REAL NOT NULL DEFAULT 0.0,
  reserved_inr REAL NOT NULL DEFAULT 0.0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, usage_date)
);

CREATE TABLE IF NOT EXISTS credit_reservations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  usage_date TEXT NOT NULL,
  estimated_inr REAL NOT NULL,
  actual_inr REAL,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'settled', 'released')),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_credit_res_active ON credit_reservations(status, expires_at);

CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  title_source TEXT NOT NULL CHECK (title_source IN ('pending', 'auto', 'fallback', 'manual')),
  mode TEXT NOT NULL CHECK (mode IN ('diagnose', 'guided_chat', 'quest')),
  starter_id TEXT,
  graph_state_json TEXT,
  active_compaction_id TEXT,
  compaction_lock_until INTEGER,
  last_export_hash TEXT,
  export_lock_until INTEGER,
  import_hash TEXT,
  last_activity_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  synced_seq INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_threads_user ON threads(user_id, last_activity_at DESC);
CREATE INDEX IF NOT EXISTS idx_threads_expiry ON threads(expires_at);

CREATE TABLE IF NOT EXISTS compactions (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  summary_markdown TEXT NOT NULL,
  covered_message_count INTEGER NOT NULL,
  source_token_estimate INTEGER NOT NULL,
  model_used TEXT NOT NULL,
  synced_seq INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system_decision')),
  content_text TEXT NOT NULL,
  token_estimate INTEGER NOT NULL DEFAULT 0,
  compaction_id TEXT REFERENCES compactions(id) ON DELETE SET NULL,
  metadata_json TEXT,
  synced_seq INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, created_at);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  content_text,
  thread_id UNINDEXED,
  message_id UNINDEXED,
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS trg_messages_fts_insert
AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(content_text, thread_id, message_id)
  VALUES (NEW.content_text, NEW.thread_id, NEW.id);
END;

CREATE TRIGGER IF NOT EXISTS trg_messages_fts_delete
AFTER DELETE ON messages BEGIN
  DELETE FROM messages_fts WHERE message_id = OLD.id;
END;

CREATE TABLE IF NOT EXISTS exported_repos (
  repo_name TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  branch TEXT NOT NULL DEFAULT 'main',
  head_sha TEXT,
  content_sha256 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending_push', 'active', 'expired', 'deleted')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_exports_user_day ON exported_repos(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_exports_expiry ON exported_repos(expires_at);

CREATE TABLE IF NOT EXISTS request_logs (
  request_id TEXT PRIMARY KEY,
  trace_id TEXT,
  route TEXT NOT NULL,
  method TEXT NOT NULL,
  user_id TEXT,
  actual_role TEXT,
  effective_role TEXT,
  status_code INTEGER NOT NULL,
  response_code TEXT NOT NULL,
  latency_ms INTEGER NOT NULL,
  debug_json TEXT,
  synced_seq INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_req_logs_created ON request_logs(created_at DESC);

CREATE TABLE IF NOT EXISTS telemetry_events (
  id TEXT PRIMARY KEY,
  request_id TEXT,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  stage TEXT NOT NULL CHECK (stage IN ('prism', 'llm', 'tts', 'title', 'compaction', 'moderation', 'translate', 'stt', 'doc_ai')),
  model TEXT NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  latency_ms INTEGER NOT NULL,
  estimated_cost_inr REAL,
  credential_source TEXT NOT NULL CHECK (credential_source IN ('hosted', 'byok_saved', 'byok_session')),
  status_code INTEGER NOT NULL,
  synced_seq INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('admin', 'user')),
  actor_user_id TEXT NOT NULL,
  actor_role TEXT NOT NULL CHECK (actor_role IN ('admin', 'user', 'service')),
  actor_display TEXT NOT NULL,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT,
  summary TEXT NOT NULL,
  diff_json TEXT,
  request_id TEXT,
  synced_seq INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_scope_created ON audit_logs(scope, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_actor_created ON audit_logs(actor_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS otlp_destinations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  endpoint_url TEXT NOT NULL,
  auth_header_name TEXT NOT NULL DEFAULT 'Authorization',
  headers_json TEXT NOT NULL DEFAULT '{}',
  resource_attrs_json TEXT NOT NULL DEFAULT '{}',
  updated_by TEXT,
  updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS wal_outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  table_name TEXT NOT NULL,
  row_pk TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('UPSERT', 'DELETE')),
  payload_json TEXT NOT NULL,
  sync_attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  synced_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wal_unsynced ON wal_outbox(synced_at, seq);

CREATE TABLE IF NOT EXISTS wal_sync_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_synced_seq INTEGER NOT NULL DEFAULT 0,
  last_success_at INTEGER,
  last_attempt_at INTEGER,
  last_error TEXT
);
INSERT OR IGNORE INTO wal_sync_state (id, last_synced_seq) VALUES (1, 0);
