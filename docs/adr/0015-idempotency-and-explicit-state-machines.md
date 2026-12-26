# ADR-0015: Explicit State Machines and Universal Idempotency Contracts

**Status:** Accepted  
**Date:** 2026-12-25  

## Context
Network retries, double-clicks, concurrent browser tabs, Cron overlaps, and dropped Postgres ACKs can cause duplicate Git export repos, double-charged daily credits, overwritten thread titles, parallel compactions, and stale Postgres replays. Relying on ad-hoc client button disabling is not enough.

## Decision
1. **Model Every Mutation as an Explicit State Machine:** Document valid transitions, guards, terminal states, and conflict codes in [STATE_MACHINES.md](../STATE_MACHINES.md) using narrow TypeScript discriminated unions and conditional SQL `WHERE` clauses (no heavyweight state-machine library).
2. **One Reusable HTTP Helper (`withIdempotency`):** Back mutating endpoints (`POST /api/threads`, `/turn`, `/tts`, `/import-json`) with `idempotency_keys(scope, user_id, key)` (24h TTL, 60s lease, SHA-256 request-hash check, exact `ApiEnvelope` replay, `422` on key reuse with different body, `409` while in flight).
3. **Content-Hash No-Op Exports & Saves:**
   * **Git Export:** Compare canonical bundle `content_sha256` against `threads.last_export_hash` while linked `exported_repos.status === 'active'` and unexpired -> return `200 NO_CHANGES_TO_EXPORT` without touching Artifacts or export quota; UI shows disabled `"Exported — no changes"`.
   * **Prompts & Settings:** Deduplicate identical Markdown+XML saves and guard publishes/edits with optimistic version/timestamp checks (`409 VERSION_CONFLICT` / `SETTINGS_CONFLICT`).
4. **Version-Guarded WAL & Immutable Credit Terminal States:** Postgres replays guard on `EXCLUDED.updated_seq >= target.updated_seq`; credit reservations only transition out of `'reserved'`.

## Consequences
* **Positive:** Safe retries across UI, edge, and replication; zero wasted Artifacts quota or double-billed credits.
* **Negative:** Requires one extra `idempotency_keys` table (24h TTL) and deterministic canonical JSON serialization for bundle hashing.
