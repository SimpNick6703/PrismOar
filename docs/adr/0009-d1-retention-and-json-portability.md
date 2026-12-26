# ADR-0009: 30-Day Sliding D1 History Retention with JSON Export/Import

**Status:** Accepted  
**Date:** 2026-12-25  

## Context
Active learning threads should persist seamlessly while users stay engaged, without bloating D1 Free indefinitely. Exported Git repos follow a stricter 24h fixed lifecycle (ADR-0006).

## Decision
1. **30-Day Sliding Retention:** Every active turn updates `threads.last_activity_at` and sets `expires_at = last_activity_at + 30d`. Hourly Worker Cron purges expired threads (cascading `messages` and `compactions`).
2. **Client-Side JSON Export & Validated Import:** Export serializes threads (including compacted archive messages) purely in the browser (0 ms Worker CPU). Import pre-validates client-side and **re-validates server-side** (text-only, byte/line caps, schema check, sanitized rendering).
3. **Decoupled 24h Git Exports:** Artifacts Git repos expire **24h from `created_at`** independently; active D1 threads can recreate a fresh Git export anytime.

## Consequences
* **Positive:** Active learners never lose ongoing work; inactive data clears automatically; users own portable backups.
* **Negative:** Display clear `"Expires in Xd"` indicators and a `<= 7d` export banner so upcoming purges are never surprising.
