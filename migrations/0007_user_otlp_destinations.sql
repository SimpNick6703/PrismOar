-- PrismOar D1 / SQLite migration 0007:
-- Add ownership mapping table for user-owned custom OTLP destinations so
-- migrations remain strictly idempotent without ALTER TABLE or rebuilding otlp_destinations.

CREATE TABLE IF NOT EXISTS otlp_destination_owners (
  destination_id TEXT PRIMARY KEY REFERENCES otlp_destinations(id) ON DELETE CASCADE,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_otlp_destination_owners_user
  ON otlp_destination_owners(owner_user_id);
