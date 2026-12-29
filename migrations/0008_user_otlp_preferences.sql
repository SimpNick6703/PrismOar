-- PrismOar D1 / SQLite migration 0008:
-- Per-user OTLP export preferences (platform opt-out + per-scope field selection).
-- Strictly idempotent without ALTER TABLE.

CREATE TABLE IF NOT EXISTS user_otlp_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  platform_otlp_opt_out INTEGER NOT NULL DEFAULT 0 CHECK (platform_otlp_opt_out IN (0, 1)),
  platform_fields_json TEXT NOT NULL DEFAULT '{"model":true,"tokens":true,"routing":true,"content":false}',
  user_fields_json TEXT NOT NULL DEFAULT '{"model":true,"tokens":true,"routing":true,"content":true}',
  updated_at INTEGER NOT NULL
);
