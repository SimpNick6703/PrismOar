ALTER TABLE otlp_destinations ADD COLUMN owner_user_id TEXT;

CREATE INDEX IF NOT EXISTS idx_otlp_owner_enabled
  ON otlp_destinations(owner_user_id, enabled);
