# ADR-0016: Dual-Scope Audit Logs and Database-Backed Runtime Configuration

**Status:** Accepted  
**Date:** 2026-12-26  

## Context
Two operational gaps surfaced during architecture review:
1. Operational settings such as daily credit budget/expiry, Postgres sync mode, multi-destination OTLP observability configs, and per-user Document Intelligence provider selection belong in D1 (editable live without redeploying) rather than static environment variables.
2. HTTP `request_logs` capture latency and error debugging, not durable state/config change history. Admins need visibility into every admin's create/edit/delete mutations, and users benefit from seeing their own account/agent-affecting changes — provided the user-facing view remains modular, low-noise, and toggleable.

## Decision
1. **Database-First Runtime Configuration:**
   * **Per-user (`user_preferences`):** Store `doc_intel_provider` (default `'sarvam'`; extensible to registered `DocumentIngestAdapter` IDs such as `'azure_foundry'`), fetched dynamically per request.
   * **Operator-managed (`app_settings` / `otlp_destinations`):** Store `credits.daily_limit_inr`, `credits.expires_at`, `postgres_sync.mode` (`disabled | http | hyperdrive`), `observability.max_active_destinations` (default `3`), `audit.user_log_enabled` (default `true`), and multi-destination OTLP entries (`endpoint_url`, `auth_header_name`, non-secret `headers_json` and `resource_attrs_json`).
   * **Encrypted secrets (`encrypted_secrets`):** Store per-destination OTLP credentials under `otlp.<id>.authorization` (AES-256-GCM encrypted, **strictly write-only** — `hasAuth: boolean` only, replaceable or clearable, never viewable after save) and optional provider secret overrides (`last4` masked).
   * **Bootstrap env secret:** Keep `SARVAM_API_KEY`, `CREDENTIAL_ENCRYPTION_KEY`, `API_AUTH_SECRET`, and fallback OAuth secrets in `.env` / Worker secrets.
2. **Append-Only Dual-Scope `audit_logs`:**
   * Written atomically inside the same D1 `batch([...])` as the CUD mutation (skipped on `NO_CHANGES` no-ops); strictly redacted (`diff_json <= 2 KB`, secrets record `last4` only).
   * **`admin` scope:** Every admin sees all admins' mutations (`prompts`, `app_settings`, `encrypted_secrets`, `otlp_destinations` recording `authChanged: true` without values, `oauth_providers`, `admin_allowlist`, `view_as`, manual jobs).
   * **`user` scope:** Strictly `scope = 'user' AND actor_user_id = session.user_id`, covering durable behavior/account/data mutations (`thread`, `user_preferences`, `byok_credentials`, `user_identities`) — excluding noisy per-turn chat messages.
   * **Modular Toggle:** User audit access is gated by `audit.user_log_enabled` (`GET /api/me/audit-logs` returns `403 AUDIT_VIEW_DISABLED` when disabled; Settings tab follows `features.userAuditLogEnabled`).
   * **Replication & Flush:** Included in `WAL_REPLICATED_TABLES` and flushed from D1 only after Postgres sync and age threshold.

## Consequences
* **Positive:** Zero-redeploy control of credits, sync mode, multi-destination OTLP exporters, and audit visibility; clear accountability across multiple admins; self-serve user change history without bloat.
* **Negative:** Requires one additional table (`audit_logs`) and strict server-side scoping tests to guarantee users never read admin or cross-user entries.
