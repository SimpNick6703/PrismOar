# PrismOar — State Machines & Idempotency Contracts

**Status:** Draft  
**Last Updated:** 2026-12-25  
**Companion Docs:** [DESIGN.md](DESIGN.md) · [ARCHITECTURE.md](ARCHITECTURE.md) · [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md)

Every mutating workflow in PrismOar is modeled as an **explicit finite state machine** with narrow TypeScript discriminated unions and SQL-guarded transitions (no heavyweight runtime state-machine library). Repeated clicks, network retries, concurrent tabs, and dropped ACKs produce **predictable, duplicate-free outcomes**.

---

## 1. Shared HTTP Idempotency Primitive (`withIdempotency`)

Reusable middleware/helper backed by D1 table `idempotency_keys`:
* **Key:** `(scope, user_id, key)` where `key` is a client-generated UUID v4 sent in `Idempotency-Key` header.
* **Rules:**
  1. Same key + same SHA-256 request body hash + `completed` -> **replay stored `ApiEnvelope`** immediately (`replayed: true`), zero duplicate side effects or credit charges.
  2. Same key + **different** request body hash -> **`422 IDEMPOTENCY_KEY_REUSED`**.
  3. Same key + `in_progress` (active 60s lease) -> **`409 REQUEST_IN_PROGRESS`**.
  4. Same key + `failed_retryable` (or expired lease) -> atomically re-acquire lease and retry safely.
  5. Records expire after **24 hours** via `MaintenanceJob` cleanup.

```mermaid
sequenceDiagram
    participant C as Client
    participant W as Worker BFF
    participant D as D1 idempotency_keys

    C->>W: "POST + Idempotency-Key + body"
    W->>D: "INSERT/CLAIM (scope, user_id, key, request_hash, lease=60s)"
    alt "Already completed & hash matches"
        D-->>W: "Stored ApiEnvelope"
        W-->>C: "Exact replay (replayed: true)"
    else "Already completed or active, hash differs"
        D-->>W: "Hash mismatch"
        W-->>C: "422 IDEMPOTENCY_KEY_REUSED"
    else "in_progress & lease active"
        D-->>W: "Active lease"
        W-->>C: "409 REQUEST_IN_PROGRESS"
    else "Lease claimed"
        W->>W: "Execute handler once"
        W->>D: "Store completed envelope (24h TTL) OR failed_retryable"
        W-->>C: "Fresh ApiEnvelope"
    end
```

---

## 2. Complete Idempotency & Transition Matrix

| Workflow | Idempotency Key / Guard | Duplicate / No-Diff Result | Invalid / Conflict Transition |
| :--- | :--- | :--- | :--- |
| **Git Export Prepare** (`POST /api/threads/:id/export-git/prepare`) | Canonical `content_sha256` over sorted `(path, normalizedText)` + active repo check + 60s `export_lock_until` | If `content_sha256 === threads.last_export_hash` AND linked repo is `active` and unexpired -> **`200 NO_CHANGES_TO_EXPORT` (`noOp: true`)**; **no** new repo, **no** token, **no** push, **no** quota burn; UI disables button (`"Exported — no changes"`) | Concurrent export while lease active -> `409 EXPORT_IN_PROGRESS`. Expired 24h repo overrides hash match and creates a fresh repo. |
| **Git Export Head Commit** (`PATCH /api/threads/:id/export-git/head`) | `(repo_name, branch, head_sha)` + `expected_prev_sha` | Exact match -> `200 OK` (`noOp: true`, no duplicate `wal_outbox` entry) | Mismatched `expected_prev_sha` -> `409 HEAD_CONFLICT`; repo already `expired`/`deleted` -> `409 EXPORT_EXPIRED` |
| **Conversation Turn** (`POST /api/threads/:id/turn`) | `Idempotency-Key` + `request_hash` | Replay stored `ApiEnvelope` (no re-moderation, no duplicate message, no double credit charge) | Different payload -> `422`; in-flight -> `409` |
| **Create Thread + One-Time Title** (`POST /api/threads`) | `Idempotency-Key` + SQL guard `WHERE title_source = 'pending'` | Returns existing thread (`replayed: true`); title **cannot** overwrite `auto`, `fallback`, or `manual` | Title call failure transitions `'pending' -> 'fallback'` cleanly |
| **Bulbul TTS** (`POST /api/tts`) | `Idempotency-Key` + `sha256(thread_id, text, voice, lang)` | Replay cached metadata / block double-click while in flight (`409`) | Upstream failure releases INR reservation |
| **Conversation Compaction** | Atomic `threads.compaction_lock_until` lease + unique `(thread_id, covered_up_to_msg_id)` | Concurrent tab sees active lease -> skip cleanly; already-compacted range -> no-op; never runs on model switch alone — runs synchronously only on next user prompt send, using the active model, then continues responding | Compaction failure clears lease, keeps all originals, falls back to tail window |
| **Daily INR Credit Ledger** | `reservation_id` PK + SQL `WHERE status = 'reserved'` | Double `settle()` or double `release()` affects `0` rows -> **safe no-op** (never double-charges or double-refunds) | Expired `reserved` lease reclaimed by Cron (`status = 'released'`) |
| **JSON Import** (`POST /api/threads/import-json`) | `import_hash` (canonical bundle SHA-256) + optional `Idempotency-Key` + `allowDuplicate` flag | Same active thread matching `import_hash` (when `!allowDuplicate`) -> returns existing thread (`replayed: true`) | Schema/extension/line/byte error fails atomically (zero partial rows) |
| **Prompts CRUD & Publish** | `content_sha256` on `prompt_versions` + `expected_active_version_id` | Saving identical Markdown+XML returns existing version (`200 NO_CHANGES`); publishing active version -> `200 NO_CHANGES` | Stale `expected_active_version_id` -> `409 VERSION_CONFLICT` |
| **Settings & Secrets Overrides** | `value_json` / `value_hash` equality + `expected_updated_at` | Identical value -> `200 NO_CHANGES` (no spurious `wal_outbox` write) | Stale `expected_updated_at` -> `409 SETTINGS_CONFLICT` |
| **Account Link / Unlink** (`GET /auth/:provider/link`, `DELETE /api/me/identities/:provider`) | `(provider, provider_user_id)` PK + `oauth_states.intent='link'` + `link_user_id` bound to `__Host-oauth-state` | Linking same provider already attached to *same* `users.id` -> `200 OK` no-op; unlinking absent provider -> `200 OK` | Already linked to **another** user -> `409 IDENTITY_ALREADY_LINKED`; unlinking final identity -> `409 LAST_IDENTITY_PROTECTED`; removing last admin -> `409 LAST_ADMIN_PROTECTED`; **never** auto-links by email |
| **Admin Allow-List & `"View As User"`** | `INSERT OR IGNORE`; idempotent `preview_role` set/clear | Re-adding existing admin, removing absent admin, or toggling same role -> `200 OK` | Removing last remaining admin -> `409 LAST_ADMIN_PROTECTED` |
| **WAL Postgres Sync** | Monotonic `seq` + version-guarded Postgres upsert (`WHERE EXCLUDED.updated_seq >= target.updated_seq`) | Replaying already-synced rows yields identical Postgres state (never regresses newer rows) | Outage leaves `last_synced_seq` unchanged; flush skips all unsynced rows |
| **OTLP Destinations** (`/api/admin/observability/destinations`) | Destination `id` PK + `assertSafeHttpsUrl` + secret-header deny-list + active cap (`<= 3` default) | Omitting `authorization` on `PATCH` preserves encrypted secret; deleting destination removes `otlp.<id>.authorization` atomically; `GET` returns `hasAuth: boolean` only (zero chars) | Active count > cap -> `422 OTLP_LIMIT_REACHED`; `headers_json` containing `authorization`/`cookie`/`host` -> `422 FORBIDDEN_HEADER`; `audit_logs` records `authChanged` bool only |
| **Audit Log Write** (dual-scope `admin` / `user`) | Appended inside same D1 `batch([...])` as the CUD mutation; skipped when mutation is a `NO_CHANGES` no-op | No duplicate entry on idempotent replay; strictly append-only (no update/delete APIs); `diff_json <= 2 KB`, redacted | Missing user-scope flag (`audit.user_log_enabled=false`) returns `403 AUDIT_VIEW_DISABLED` on user read endpoint |
| **Maintenance Jobs** | Idempotent deletes; `NOT_FOUND` treated as success | Double Cron / manual `"Run Now"` produces identical state | Per-item error isolation (one failure does not abort batch) |
| **Worker Git Packfile Push** (`src/worker/git-pack-push.ts`) | Tree/content hash comparison before commit + non-force push | Identical tree -> skip commit & push cleanly | `403` refreshes token once; non-FF fails cleanly without force-pushing |
| **SQL Migrations** | `schema_migrations(filename PRIMARY KEY, applied_at)` | Already-applied migration -> skip | Failed migration aborts startup/deploy cleanly |

---

## 3. Explicit Entity State Machines

### 3.1 Exported Git Repository (`exported_repos.status`)
```mermaid
stateDiagram-v2
    [*] --> pending_push: "prepare (hash changed / expired + lock)"
    pending_push --> active: "head patched with pushed SHA"
    pending_push --> expired: "push abandoned > 15m"
    active --> active: "prepare with matching hash (NO_CHANGES_TO_EXPORT)"
    active --> expired: "now >= created_at + 24h (Cron marks D1 status = 'expired')"
    expired --> [*]
```
* **Guard:** Calling **Export to Git** when `status === 'active'`, `now < expires_at`, and `content_sha256 === threads.last_export_hash` returns `200 NO_CHANGES_TO_EXPORT` without touching Artifacts or quota. Hourly maintenance (`expireExportedRepos` in `src/worker/maintenance.ts`) marks up to `20` expired `exported_repos` rows as `status = 'expired'` in D1 per run without deleting Cloudflare Artifacts repositories.

### 3.2 Thread Title (`threads.title_source`)
```mermaid
stateDiagram-v2
    [*] --> pending: "thread created"
    pending --> auto: "sarvam-105b low-effort OK"
    pending --> fallback: "error / timeout / empty"
    pending --> manual: "user rename"
    auto --> manual: "user rename"
    fallback --> manual: "user rename"
    manual --> manual: "user rename"
```
* **Guard:** Auto-title SQL update always includes `WHERE id = ? AND title_source = 'pending'`.

### 3.3 Credit Reservation (`credit_reservations.status`)
```mermaid
stateDiagram-v2
    [*] --> reserved: "atomic balance check OK"
    reserved --> settled: "upstream OK (irreversible)"
    reserved --> released: "upstream error / mod flag (irreversible)"
    reserved --> released: "lease expired via Cron (irreversible)"
    settled --> [*]
    released --> [*]
```
* **Guard:** Every transition requires `WHERE id = ? AND status = 'reserved'`; terminal states (`settled`, `released`) are immutable.

### 3.4 Idempotency Key (`idempotency_keys.state`)
```mermaid
stateDiagram-v2
    [*] --> in_progress: "claim 60s lease"
    in_progress --> completed: "handler succeeds (replayable 24h)"
    in_progress --> failed_retryable: "transient error / lease expired"
    failed_retryable --> in_progress: "re-claim lease on retry"
    completed --> [*]: "TTL 24h purge"
```

### 3.5 Prompt Version (`prompt_versions.status`)
```mermaid
stateDiagram-v2
    [*] --> draft: "new version saved (hash deduped)"
    draft --> published: "publish (optimistic lock)"
    published --> archived: "newer version published"
    archived --> published: "rollback / re-publish"
```
* **Invariant:** Exactly **one** `published` version per `prompt_slug` at any time (updated inside a single D1 `batch([...])`).

### 3.6 Linked Identity Lifecycle (`user_identities`)
```mermaid
stateDiagram-v2
    [*] --> Linked: "first login creates users.id + identity"
    Linked --> Linked: "link 2nd provider (intent=link, same users.id)"
    Linked --> Conflict: "2nd provider already owned by another user (409)"
    Linked --> Unlinked: "DELETE identity (count > 1 and not last admin)"
    Linked --> Protected: "DELETE last identity or last admin (409)"
```
