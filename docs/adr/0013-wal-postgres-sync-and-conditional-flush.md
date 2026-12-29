# ADR-0013: WAL Outbox Sync to Hosted Postgres (~5s Durable Object Alarm) and Conditional Flush

**Status:** Superseded  
**Date:** 2026-12-25  

> **Supersession Note:** The ~5s Durable Object alarm (`WalSyncCoordinator`) was superseded by the shipped 5-minute Cloudflare Workers Cron trigger (`*/5 * * * *`) configured in `wrangler.jsonc` and executed via `src/worker/index.ts`, `src/worker/maintenance.ts`, and `src/worker/archive/archive-sink.ts`. The original historical decision is preserved below.

## Context
PrismOar replicates archival data from Cloudflare D1 to a hosted Postgres database ~5 seconds after writes, supports full outage catch-up when Postgres recovers, and runs age-based D1 flushing (`15`–`30` days configurable) without losing unsynced rows. Cloudflare Workers Cron Triggers have a **1-minute minimum** interval and cannot fire every 5 seconds.

## Decision
1. **Atomic WAL Outbox (`wal_outbox` + `wal_sync_state`):** Tracked D1 writes append change records (`seq`, `table_name`, `row_pk`, `op`, `payload_json`) inside the same D1 `batch([...])`.
2. **~5s Debounced Durable Object Alarm (`WalSyncCoordinator`):** Included on **Workers Free** (SQLite-backed DO). Writes call `scheduleSync()` setting an alarm `now + wal_sync_debounce_seconds` (default `5s`). On alarm, push idempotent batches (`seq > last_synced_seq`) via pluggable **`ArchiveSink`** selected live via Admin Panel setting `postgres_sync.mode` in D1 `app_settings` (`http` HTTPS sink for Neon/Supabase/ingest, `hyperdrive` TCP sink, or `disabled`).
3. **Outage Catch-Up:** On Postgres failure, `last_synced_seq` does **not** advance. Alarms retry with exponential backoff (`30s -> 2m -> 10m -> 30m`), backed by a `*/5 * * * *` Cron safety net and a manual Admin **"Sync Now"** button.
4. **Safe Conditional Flush:** Hourly Cron deletes aged rows from flushable tables (`messages`, `request_logs`, `telemetry_events`, `wal_outbox`, expired `threads`) **strictly when `created_at < now - d1_flush_after_days` AND `synced_seq <= last_synced_seq`**. Live config/identity tables (`users`, `admin_allowlist`, `prompts`, `prompt_versions`, `app_settings`, `encrypted_secrets`, active `sessions`/`byok_credentials`, today's `credit_balances`) are replicated, never age-flushed.

## Consequences
* **Positive:** Near-real-time (~5s) replication on Workers Free, guaranteed outage recovery, zero risk of flushing unsynced data.
* **Negative:** Requires selecting `postgres_sync.mode` (`http`, `hyperdrive`, or `disabled`) in the Admin Console (with `env.HYPERDRIVE` binding present for `hyperdrive`) and monitoring `unsyncedCount` during extended outages.
