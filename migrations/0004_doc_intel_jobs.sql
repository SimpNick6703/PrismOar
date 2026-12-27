-- PrismOar D1 / SQLite migration 0004:
-- Add transient doc_intel_jobs table to bind Document Intelligence job IDs
-- to their owning user and credential source, preventing cross-user polling (IDOR).

CREATE TABLE IF NOT EXISTS doc_intel_jobs (
  job_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_source TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (provider, job_id)
);
CREATE INDEX IF NOT EXISTS idx_doc_intel_jobs_expiry ON doc_intel_jobs(expires_at);
