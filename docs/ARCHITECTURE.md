# PrismOar — Technical Architecture

**Status:** Draft  
**Last Updated:** 2026-12-30  
**Companion Docs:** [MODULARITY.md](MODULARITY.md) · [STATE_MACHINES.md](STATE_MACHINES.md) · [DESIGN.md](DESIGN.md) · [FEATURES.md](FEATURES.md) · [ADRs](adr/README.md) · [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md)

---

## 1. System Architecture

* **Edge Runtime:** Strict **TypeScript** on Cloudflare Workers Free (native D1 and Artifacts bindings).
* **Review & Local Docker Parity:** Strict **Python 3.11+** package (`tools/prism_tools/`, zero `Any`) running in local Docker against SQLite using the exact same `migrations/0001_init.sql` (plus an optional Postgres container for testing WAL catch-up and conditional flush).

```mermaid
flowchart TD
    subgraph Client["Browser SPA (0 ms Worker CPU)"]
        UI["Low-Glare Blueprint UI (User + Admin Console)"]
        Diff["Split Diff Viewer (Hide Unchanged Lines)"]
        Mini["Corner Straight-Line Board Mini-Game"]
        Graph["Graph Engine (Layout, BFS, Cycle, Entropy)"]
        JsonIO["JSON Export / Pre-Validate + Markdown Sanitize"]
        GitUI["Git Snapshot Panel (Text/Doc-Only 24h Export)"]
    end

    subgraph Edge["Cloudflare Edge (Workers Free)"]
        Assets["Static Assets (/, /privacy, /terms, /llms.md, /robots.txt, Starters)"]
        BFF["Hono Worker BFF (/api/*, /auth/* ONLY)"]
        Cron["Cron (*/5 * * * * WAL Sync, 0 * * * * Hourly Flush & TTL)"]
        D1[("Cloudflare D1 (Primary DB + Prompts + Settings + wal_outbox + request_logs)")]
        Artifacts[("Cloudflare Artifacts (On-Demand 24h Git Exports)")]
    end

    subgraph External["External Services (All Vendor Adapters Plug-and-Play)"]
        OAuth["Plug-In OAuth2 / OIDC Providers (Discord default)"]
        Mod["Hosted /moderations (omni-moderation-latest)"]
        AI["AI / Models / Chat / Compaction / Title / Prism / Bulbul / Doc Intel (Sarvam or Azure BYOK)"]
        OTLP["OTLP/HTTP JSON Collectors (Langfuse, Grafana, Honeycomb, etc.)"]
        PG[("Hosted Postgres Archive (HTTP or Hyperdrive Sink)")]
    end

    UI --> Diff
    UI --> Mini
    UI --> Graph
    UI --> JsonIO
    UI --> GitUI
    UI -->|"Static GET (0 ms Worker)"| Assets
    UI -->|"HTTPS + __Host-session / X-CSRF-Token (or Bearer API_AUTH_SECRET)"| BFF
    BFF -->|"Git Smart HTTP packfile push"| Artifacts
    BFF -->|"Atomic batch (data + wal_outbox)"| D1
    BFF -->|"waitUntil batched OTLP JSON fan-out"| OTLP
    Cron -->|"Batch seq > last_synced_seq"| PG
    Cron --> D1
    Cron --> Artifacts
    BFF --> OAuth
    BFF --> Mod
    BFF --> AI
```

---

## 2. Client-Side Offloading Audit (10 ms Workers Free CPU Cap)

| Workload | Where | Worker CPU |
| :--- | :---: | :---: |
| `/`, `/privacy`, `/terms`, `/llms.md`, `/robots.txt`, 3 starters | **Static Assets** | **0 ms** |
| Corner board mini-game, graph layout, BFS, cycle check, entropy math | **Browser** | **0 ms** |
| **Prompt split diff computation + hide-unchanged-lines folding** | **Browser** | **0 ms** |
| Markdown parsing & XSS-safe rendering (`SafeMarkdown`) | **Browser** | **0 ms** |
| JSON export serialization & import pre-validation | **Browser** (+ cheap Worker check) | ~0.2 ms import |
| Git snapshot bundle preview & canonical hashing | **Browser** (+ Worker packfile push in `src/worker/git-pack-push.ts`) | ~0.5 ms export |
| `<audio>` playback, `% credits used` formatting | **Browser** | **0 ms** |
| Auth (`AuthProvider` registry, `__Host-` cookies / `API_AUTH_SECRET` constant-time check), RBAC + `effectiveRole`, CSRF, `Origin` | **Worker BFF** | ~0.5–1 ms |
| AES-256-GCM BYOK & Admin secret override crypto | **Worker BFF** | < 0.5 ms |
| Prompt D1 fetch + allow-listed `{{var}}` substitution | **Worker BFF** | < 0.5 ms |
| Request envelope wrap + redacted `request_logs` write + `waitUntil` multi-destination OTLP push | **Worker BFF** | < 0.5 ms |
| Hosted `/moderations`, AI proxy, Title, Compaction, Artifacts RPC | **Worker BFF** | I/O-bound `fetch` |
| WAL batch sync (`*/5 * * * *` 5-minute Cron trigger) | **Cron Handler** | Scheduled off-path |
| Hourly maintenance (conditional D1 flush, 24h Git expiry, 30d/15d TTL) | **Cron Handler** | Scheduled off-path |

---

## 3. Unified D1 / SQLite Schema (`migrations/0001_init.sql` Blueprint)

Compatible verbatim with **Cloudflare D1** and **local Python SQLite**. All queries strictly parameterized.

```sql
-- Core identity, multi-provider OAuth links, RBAC & preferences
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,                   -- Provider-independent internal ID ("usr_<uuid>")
  display_name TEXT NOT NULL,
  avatar_url TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_identities (
  provider TEXT NOT NULL,                -- e.g. "discord", "github", "google", "oidc-custom"
  provider_user_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  profile_json TEXT,                     -- Non-secret sanitized display metadata
  created_at INTEGER NOT NULL,
  PRIMARY KEY (provider, provider_user_id)
);
CREATE INDEX IF NOT EXISTS idx_user_identities_user ON user_identities(user_id);

CREATE TABLE IF NOT EXISTS oauth_providers (
  id TEXT PRIMARY KEY,                   -- e.g. "discord", "github", "oidc-corp"
  display_name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  authorize_url TEXT NOT NULL,
  token_url TEXT NOT NULL,
  user_info_url TEXT NOT NULL,
  scopes_json TEXT NOT NULL,             -- JSON string array
  redirect_uri TEXT NOT NULL,            -- https://<host>/auth/<id>/callback
  use_pkce INTEGER NOT NULL DEFAULT 1 CHECK (use_pkce IN (0, 1)),
  profile_mapping_json TEXT NOT NULL,    -- { idPath, namePath, avatarPath }
  updated_by TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_allowlist (
  provider TEXT NOT NULL,                -- e.g. "discord", "github"
  provider_user_id TEXT NOT NULL,
  note TEXT,
  added_by TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (provider, provider_user_id)
);

CREATE TABLE IF NOT EXISTS user_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  moderation_opt_out INTEGER NOT NULL DEFAULT 0 CHECK (moderation_opt_out IN (0, 1)),
  doc_intel_provider TEXT NOT NULL DEFAULT 'sarvam', -- Per-user DocumentIngestAdapter ID ('sarvam' | 'azure')
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  intent TEXT NOT NULL DEFAULT 'login' CHECK (intent IN ('login','link')),
  link_user_id TEXT REFERENCES users(id) ON DELETE CASCADE, -- Set only when intent='link'
  pkce_verifier TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_hash TEXT NOT NULL,
  preview_role TEXT CHECK (preview_role IN ('user')), -- NULL = actual role; 'user' = admin "View As User"
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- Hot-swappable runtime settings & encrypted secret overrides (Admin console)
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  description TEXT,
  updated_by TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS encrypted_secrets (
  key TEXT PRIMARY KEY,                  -- e.g. SARVAM_API_KEY, MODERATION_API_KEY, otlp.<id>.authorization
  ciphertext TEXT NOT NULL,              -- AES-256-GCM (AAD = "secret:" || key)
  iv TEXT NOT NULL,
  key_version TEXT NOT NULL,
  last4 TEXT,                            -- Masked display hint only (never plaintext)
  updated_by TEXT,
  updated_at INTEGER NOT NULL
);

-- D1-backed versioned prompts (Markdown + XML-like role tags)
CREATE TABLE IF NOT EXISTS prompts (
  slug TEXT PRIMARY KEY,                 -- e.g. chat.system, mode.diagnose, title.generate, compaction.summarize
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
  content_md TEXT NOT NULL,              -- Markdown + XML role tags
  content_sha256 TEXT NOT NULL,          -- Deduplicates no-op saves
  change_summary TEXT,
  status TEXT NOT NULL CHECK (status IN ('draft','published','archived')),
  created_by TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (prompt_slug, version_number)
);
CREATE INDEX IF NOT EXISTS idx_prompt_versions_slug ON prompt_versions(prompt_slug, version_number DESC);

-- Reusable HTTP idempotency guard (24h TTL cleanup via MaintenanceJob)
CREATE TABLE IF NOT EXISTS idempotency_keys (
  scope TEXT NOT NULL,                   -- e.g. "thread.create", "thread.turn", "thread.tts", "git.export"
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key TEXT NOT NULL,                     -- Client UUID v4 (Idempotency-Key header)
  request_hash TEXT NOT NULL,            -- SHA-256 of canonical request payload
  state TEXT NOT NULL CHECK (state IN ('in_progress','completed','failed_retryable')),
  status_code INTEGER,
  response_json TEXT,                    -- Stored ApiEnvelope for exact replay
  lease_until INTEGER NOT NULL,          -- 60s safety lease
  expires_at INTEGER NOT NULL,           -- +24h cleanup
  created_at INTEGER NOT NULL,
  PRIMARY KEY (scope, user_id, key)
);
CREATE INDEX IF NOT EXISTS idx_idempotency_expiry ON idempotency_keys(expires_at);

-- Opt-in 15d encrypted BYOK credentials
CREATE TABLE IF NOT EXISTS byok_credentials (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  ciphertext TEXT NOT NULL,              -- AES-256-GCM (AAD = user_id)
  iv TEXT NOT NULL,
  key_version TEXT NOT NULL,
  plan_tier TEXT NOT NULL CHECK (plan_tier IN ('payg','pro','growth','business','custom')),
  max_output_tokens INTEGER NOT NULL,
  preferred_model TEXT,
  expires_at INTEGER NOT NULL,           -- updated_at + 15d
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_byok_expiry ON byok_credentials(expires_at);

-- Daily hosted INR credit ledger (UTC YYYY-MM-DD; BYOK exempt)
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
  status TEXT NOT NULL CHECK (status IN ('reserved','settled','released')),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_credit_res_active ON credit_reservations(status, expires_at);

-- Threads, compactions, messages & on-demand 24h Git exports
CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,                   -- Generated once, <= 5 words, no emojis
  title_source TEXT NOT NULL CHECK (title_source IN ('pending','auto','fallback','manual')),
  mode TEXT NOT NULL CHECK (mode IN ('diagnose','guided_chat','quest')),
  starter_id TEXT,
  graph_state_json TEXT,
  active_compaction_id TEXT,
  compaction_lock_until INTEGER,         -- Prevents parallel duplicate compactions
  last_export_hash TEXT,                 -- Canonical bundle SHA-256 for no-op Git export detection
  export_lock_until INTEGER,             -- Prevents duplicate concurrent Git export creation
  import_hash TEXT,                      -- Deduplicates identical JSON re-imports
  last_activity_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,           -- Sliding: last_activity_at + 30d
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
  role TEXT NOT NULL CHECK (role IN ('user','assistant','system_decision')),
  content_text TEXT NOT NULL,
  token_estimate INTEGER NOT NULL DEFAULT 0,
  compaction_id TEXT REFERENCES compactions(id) ON DELETE SET NULL,
  metadata_json TEXT,
  synced_seq INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, created_at);

CREATE TABLE IF NOT EXISTS exported_repos (
  repo_name TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  branch TEXT NOT NULL DEFAULT 'main',
  head_sha TEXT,
  content_sha256 TEXT NOT NULL,          -- Exact bundle hash of latest push
  status TEXT NOT NULL CHECK (status IN ('pending_push','active','expired','deleted')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL            -- Fixed: created_at + 24h
);
CREATE INDEX IF NOT EXISTS idx_exports_user_day ON exported_repos(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_exports_expiry ON exported_repos(expires_at);

-- Request-ID debug store (redacted; no secrets/cookies/tokens) & telemetry
CREATE TABLE IF NOT EXISTS request_logs (
  request_id TEXT PRIMARY KEY,
  trace_id TEXT,                         -- Links directly to exported OTLP trace
  route TEXT NOT NULL,
  method TEXT NOT NULL,
  user_id TEXT,
  actual_role TEXT,
  effective_role TEXT,
  status_code INTEGER NOT NULL,
  response_code TEXT NOT NULL,
  latency_ms INTEGER NOT NULL,
  debug_json TEXT,                       -- Redacted error/context summary
  synced_seq INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_req_logs_created ON request_logs(created_at DESC);

CREATE TABLE IF NOT EXISTS telemetry_events (
  id TEXT PRIMARY KEY,
  request_id TEXT,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  stage TEXT NOT NULL CHECK (stage IN ('prism','llm','tts','title','compaction','moderation','translate','stt','doc_ai')),
  model TEXT NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  latency_ms INTEGER NOT NULL,
  estimated_cost_inr REAL,
  credential_source TEXT NOT NULL CHECK (credential_source IN ('hosted','byok_saved','byok_session')),
  status_code INTEGER NOT NULL,
  synced_seq INTEGER,
  created_at INTEGER NOT NULL
);

-- Append-only dual-scope audit log (CUD state/config mutations; strictly redacted)
CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('admin','user')),
  actor_user_id TEXT NOT NULL,           -- Internal users.id (or 'service:api_auth')
  actor_role TEXT NOT NULL CHECK (actor_role IN ('admin','user','service')),
  actor_display TEXT NOT NULL,           -- Snapshot display label at action time
  action TEXT NOT NULL,                  -- e.g. 'prompt.publish', 'setting.update', 'preference.update'
  resource_type TEXT NOT NULL,           -- e.g. 'prompt', 'app_setting', 'secret', 'thread', 'byok'
  resource_id TEXT,
  summary TEXT NOT NULL,                 -- Short human-readable redacted summary
  diff_json TEXT,                        -- Redacted before/after delta (<= 2 KB; secrets show last4 only)
  request_id TEXT,                       -- Links directly to request_logs + OTLP trace_id
  synced_seq INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_scope_created ON audit_logs(scope, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_actor_created ON audit_logs(actor_user_id, created_at DESC);

-- Hot-pluggable multi-destination OTLP/HTTP JSON exporters (strictly excluded from wal_outbox)
CREATE TABLE IF NOT EXISTS otlp_destinations (
  id TEXT PRIMARY KEY,                   -- e.g. "dst_<uuid>" or slug
  name TEXT NOT NULL,                    -- e.g. "Langfuse Cloud", "Grafana Tempo"
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  endpoint_url TEXT NOT NULL,            -- HTTPS URL validated by assertSafeHttpsUrl
  auth_header_name TEXT NOT NULL DEFAULT 'Authorization', -- Allow-listed secret header name
  headers_json TEXT NOT NULL DEFAULT '{}',       -- Optional non-secret custom headers (deny-lists auth/cookie/host)
  resource_attrs_json TEXT NOT NULL DEFAULT '{}', -- Optional non-secret OTel resource metadata
  updated_by TEXT,
  updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

-- WAL outbox & replication cursor (D1 -> Hosted Postgres)
CREATE TABLE IF NOT EXISTS wal_outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  table_name TEXT NOT NULL,
  row_pk TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('UPSERT','DELETE')),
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
```

*(Plus `graph_nodes` and `graph_edges` indexed on `(graph_id, src)` / `(graph_id, dst)` for bounded `WITH RECURSIVE` queries, `migrations/0002_seed_config.sql` seeding initial Markdown + XML-tagged prompts and default `app_settings` rows, and `migrations/0007_user_otlp_destinations.sql` adding the idempotent `otlp_destination_owners(destination_id, owner_user_id, created_at)` mapping table with `idx_otlp_destination_owners_user` to separate user-owned custom OTLP destinations from platform destinations without `ALTER TABLE`.)*

---

## 4. Standardized API Envelope, Auth & Route Surface

### 4.1 Response Envelope (`src/shared/api-envelope.ts`)
Every JSON response conforms to `ApiEnvelope<TData>`:
```ts
export interface ApiErrorDetail {
  readonly code: string;
  readonly retryable: boolean;
  readonly details?: Readonly<Record<string, string | number | boolean | null>>;
}

export interface ApiEnvelope<TData> {
  readonly success: boolean;
  readonly statusCode: number;
  readonly responseCode: string;
  readonly message: string;
  readonly requestId: string;
  readonly timestamp: string;
  readonly data: TData | null;
  readonly error: ApiErrorDetail | null;
}
```
Header `X-Request-Id` is always echoed on **all** responses (including streamed TTS audio).

### 4.2 Dual Auth Surface
1. **Browser SPA:** `__Host-session` (`HttpOnly; Secure; SameSite=Lax; Path=/`, no `Domain`) + `__Host-csrf` + exact `Origin === APP_ORIGIN` + `X-CSRF-Token`.
2. **OAuth Login CSRF & Session Fixation Defense:** Every `/auth/:provider/login` sets an `HttpOnly; Secure; SameSite=Lax` `__Host-oauth-state` cookie matching `oauth_states.state_hash`. Callback atomically deletes the single-use `oauth_states` row, validates the cookie match, and issues a **brand-new 256-bit session token** (never reuses any pre-auth cookie).
3. **Programmatic API Clients (`API_AUTH_SECRET`):** Verified by hashing both values with SHA-256 and calling WebCrypto **`crypto.subtle.timingSafeEqual`** (constant-time, never naive `===`). Defaults strictly to a scoped **`service` principal** (never grants `/api/admin/*` unless explicitly opted in via `API_AUTH_ALLOW_ADMIN=true`).

```mermaid
sequenceDiagram
    participant U as Browser
    participant W as Worker BFF
    participant D as D1 oauth_states / sessions
    participant P as OAuth Provider

    U->>W: "GET /auth/:provider/login"
    W->>D: "Insert state_hash + pkce_verifier (10m TTL)"
    W-->>U: "302 authorizeUrl + Set-Cookie __Host-oauth-state"
    U->>P: "User approves scopes"
    P-->>U: "302 /auth/:provider/callback?code=...&state=..."
    U->>W: "GET /auth/:provider/callback + __Host-oauth-state"
    W->>D: "DELETE WHERE state_hash = ? AND expires_at > now RETURNING provider, pkce_verifier"
    W->>W: "Verify cookie matches state; assertSafeHttpsUrl(tokenUrl/userInfoUrl)"
    W->>P: "Exchange code (redirect: manual)"
    W->>D: "Upsert user_identities; issue fresh 256-bit session hash"
    W-->>U: "302 / + fresh __Host-session & __Host-csrf (clear __Host-oauth-state)"
```

### 4.3 Route Surface (`/api/*`, `/auth/*` Only)
* **Public:** `GET /api/health` *(also accepts `HEAD`; returns `405` for other methods)*, `GET /auth/providers` *(lists enabled OAuth providers dynamically for login UI)*. Static/SEO paths (`/`, `/privacy`, `/terms`, `/llms.md`, `/robots.txt`, `/sitemap.xml`, `/starters/*.json`) are served via Cloudflare Static Assets / SPA fallback rather than Worker Hono routes.
* **Auth (Parameterized, Plug-and-Play — Discord & GitHub Built-In):** `GET /auth/:provider/login`, `GET /auth/:provider/callback` *(never auto-links by email)*, `POST /auth/logout`
* **User (`effectiveRole` = `user` or `admin`):**
  * `GET /api/me` *(includes `features.userAuditLogEnabled` and `preferences.docIntelProvider`)*, `GET /api/me/credits`, `GET/PATCH /api/me/preferences` *(moderation opt-out, `doc_intel_provider`)*, `GET /api/me/identities`, `DELETE /api/me/identities/:provider` *(blocks last-identity & last-admin unlink)*, `GET /api/me/audit-logs` *(gated by `audit.user_log_enabled`; strictly `scope = 'user' AND actor_user_id = session.user_id`)*, `GET/PUT/DELETE /api/me/observability/destination`, `PUT /api/me/observability/preferences`, `POST /api/me/observability/destination/test` *(single user-owned OTLP destination with Langfuse `Basic ` auto-prefixing, platform opt-out, per-scope field toggles, and write-only encrypted auth header)*
  * `POST/DELETE /api/settings/sarvam`, `GET /api/models`
  * `GET/POST /api/threads`, `GET/PATCH/DELETE /api/threads/:id`, `POST /api/threads/:id/turn`, `GET /api/threads/:id/transcript/search?q=...`
  * `POST /api/tts`, `POST /api/doc-intel/jobs`, `GET /api/doc-intel/jobs/:jobId`
  * `POST /api/threads/import-json`, `POST /api/threads/:id/export-git/prepare`, `PATCH /api/threads/:id/export-git/head`
* **Admin (`effectiveRole === 'admin'`):**
  * `GET /api/admin/prompts`, `GET /api/admin/prompts/:slug`, `POST /api/admin/prompts/:slug/versions`
  * `GET /api/admin/settings`, `PATCH /api/admin/settings/:key`, `GET /api/admin/secrets`, `PUT/DELETE /api/admin/secrets/:key` *(write-only; returns `last4` metadata only)*
  * `GET/POST /api/admin/admins`, `DELETE /api/admin/admins/:provider/:providerUserId` *(manages `(provider, provider_user_id)`; prevents removing last admin)*
  * `GET /api/admin/debug/:requestId`
  * `GET /api/admin/audit-logs?scope=admin|user&actorUserId=&resourceType=&action=&requestId=&cursor=&limit=` *(returns all admins' CUD actions and optional user-scope filter)*
  * `GET/POST /api/admin/observability/destinations`, `POST /api/admin/observability/destinations/:id/test`, `DELETE /api/admin/observability/destinations/:id` *(multi-destination OTLP management; `Authorization` is strictly write-only — returns `hasAuth` boolean only, never header contents)*
  * `POST /api/admin/view-as` *(sets `preview_role = 'user'`)*
* **Admin Exit (`actualRole === 'admin'`):**
  * `POST /api/admin/view-as/exit` *(clears `preview_role`)*

---

## 5. Multi-Destination OTLP Observability & Serverless Gateway Standards (`src/worker/observability/otlp-exporter.ts`)

* **Hot-Pluggable Destinations (`otlp_destinations`):** Modeled on vendor-neutral OTLP/HTTP JSON export (works with Langfuse, Grafana Cloud, Honeycomb, Axiom, Jaeger, or any OpenTelemetry Collector — zero vendor lock-in). Each destination stores `endpoint_url` (validated via `assertSafeHttpsUrl`), `auth_header_name` (default `Authorization`), optional non-secret custom headers (`headers_json`, deny-listing `authorization`, `proxy-authorization`, `cookie`, `host`, `content-length`, `transfer-encoding`, and `auth_header_name`), and optional non-secret OTel resource attributes/metadata (`resource_attrs_json`, merged with `service.name = "prismoar"`).
* **Write-Only Encrypted Auth:** Each destination's secret header value (e.g., `Basic <base64(public:secret)>` for Langfuse or `Bearer <token>` for other collectors) is saved **exclusively** in D1 `encrypted_secrets` under `otlp.<id>.authorization` (AES-256-GCM, `AAD="secret:otlp.<id>.authorization"`). Read endpoints return strictly `hasAuth: true | false` — **zero characters** of the saved value can ever be viewed, only replaced or cleared.
* **Bounded Multi-Destination Fan-Out:** Caps enabled platform destinations at `observability.max_active_destinations` (default `3`, max `5` in `app_settings`) plus at most `1` owner-scoped custom destination per signed-in user (`otlp_destination_owners` + `user_otlp_preferences` from `migrations/0008_user_otlp_preferences.sql`). `src/worker/observability/emit-turn-trace.ts` batches the destination and preference lookup into turn preparation (zero extra D1 round-trip), emits OpenTelemetry GenAI / Langfuse semantic attributes (`gen_ai.operation.name`, `gen_ai.request.model`, `gen_ai.response.model`, `langfuse.observation.type`, `gen_ai.conversation.id`, `session.id`, `user.id`, `gen_ai.usage.*`), defaults platform destinations to metadata-only (`content: false`) while defaulting the user's own custom destination to full secret-redacted export (`content: true`, including `gen_ai.input.messages`, `gen_ai.output.messages`, `langfuse.observation.input`, `langfuse.observation.output`), and honors per-user platform opt-out and field checkboxes. Bare keys saved for `*.langfuse.com` `Authorization` headers are auto-prefixed with `"Basic "`. Sends one batched `POST` per destination group via `Promise.allSettled` inside `ctx.waitUntil(...)` with a `3,000 ms` `AbortController` timeout and `redirect: "manual"`.
* **Test Probe:** `POST /api/admin/observability/destinations/:id/test` (and `POST /api/me/observability/destination/test`, rate-limited at 5/min) sends one synthetic probe span (`prismoar.probe = true`, plus `prismoar.test = true` on user probes) and returns HTTP status code and latency only (never echoing credentials or raw upstream secret errors).
* **Transport:** Lightweight native `fetch` sending OTLP/JSON (`Content-Type: application/json`), avoiding heavy OpenTelemetry Node SDKs in the Worker bundle. *(Verify `http/json` acceptance during Slice 0 spike; fallback to minimal protobuf encoder only if required.)*
* **Correlation:** Sets W3C `traceId` matching `request_logs.trace_id`, explicit `parentSpanId` nesting across sub-steps (moderation, compaction, Prism, chat, title), and propagates trace headers (`traceparent`, plus optional gateway-specific `cf-aig-otel-trace-id` / `cf-aig-otel-parent-span-id` when routing through a serverless AI gateway) so multi-step turns appear under **one parent trace** in every connected collector. Attribute `prismoar.request_id` = `requestId`. Redacts secrets/API keys/cookies strictly before export.
* **Serverless OpenAI-Compatible Provider Interop Guards:**
  1. **`thought_signature` preservation:** Never strip `thought_signature` on tool calls across turns — check top-level `tc.thought_signature`, `tc.extra_content.google.thought_signature`, and `tc.provider_specific_fields.thought_signature`, round-tripping verbatim for reasoning/Gemini-family models.
  2. **`image_url` compatibility:** Slice 1 stays text-only (no `image_url` parts); Slice 2 Document Intelligence extracts text before calling chat, and any future multimodal turn handles unsupported `image_url` rejections gracefully instead of crashing the thread.
  3. **Malformed/concatenated tool-call JSON guard:** Parse tool-call arguments defensively so adjacent concatenated JSON chunks from serverless gateways fail cleanly or split safely rather than raising unhandled syntax errors.

### 5.1 Compacted Transcript Search (`TranscriptSearchProvider`)
* **`LIKE`:** Trivial SQL, zero `/export` quirks — but unranked, slow full scans, weak on multi-word queries.
* **Vector + Rerank:** Semantic recall, but adds embedding latency/cost/infra and **misses exact error codes, IDs, and node names** (`AUTH_INVALID`, `ntp-drift-worker`). Parked as optional Slice 3 `HybridVectorSearchProvider`.
* **`FTS5` with `BM25` (Slice 1 Default):** Built into **Cloudflare D1 and local Python SQLite** (0 external subrequests, zero embedding cost, built-in `bm25()` relevance ranking, `porter` stemming, exact token and phrase matching). Backed by `messages_fts` virtual table kept in sync via triggers inside `migrations/0001_init.sql` behind `TranscriptSearchProvider` (`LikeSearchProvider` available as fallback).
  * **D1 `/export` Caveat:** D1's `/export` endpoint rejects databases with FTS5 virtual tables. Export procedure: drop `messages_fts` -> run export -> recreate `messages_fts` + triggers -> run `INSERT INTO messages_fts(messages_fts) VALUES('rebuild');`.

### 5.2 Postgres WAL Sink Connectivity (Hyperdrive / HTTP)
* **Hyperdrive (TCP, Workers Free):** Supported using five standard Postgres parameters (`POSTGRES_DB_HOST`, `POSTGRES_DB_PORT`, `POSTGRES_DB_NAME`, `POSTGRES_DB_USER`, `POSTGRES_DB_PASSWORD`), assembled into `postgresql://<user>:<pass>@<host>:<port>/<db>` when creating the binding with `npx wrangler hyperdrive create <name> --connection-string="..."` (`env.HYPERDRIVE`, `HyperdrivePgSink`).
* **HTTP (HTTPS Sink):** Alternative plug-in (`PostgresHttpSink`) for HTTPS Postgres ingest endpoints (e.g., Neon, Supabase, or a custom ingest route).

---

## 6. WAL Sync Mechanics (5-Minute Cron `*/5 * * * *` + `ArchiveSink`)

* **Scheduled Execution:** Runs via the 5-minute Cron trigger (`*/5 * * * *`) wired in `wrangler.jsonc` and `src/worker/index.ts`, calling `src/worker/maintenance.ts` and `src/worker/archive/archive-sink.ts` (no Durable Objects binding required on Workers Free).
* **Flow:**
  1. D1 mutation runs `db.batch([writeMainRow, insertWalOutbox])`.
  2. Every 5 minutes (`*/5 * * * *`), the scheduled handler invokes `syncWalOutbox` in `src/worker/maintenance.ts` to read up to `wal_sync_batch_size` rows where `synced_at IS NULL ORDER BY seq ASC`.
  3. Calls pluggable **`ArchiveSink.applyBatch(rows)`** in `src/worker/archive/archive-sink.ts` (`http` mode: HTTPS JSON upsert to hosted Postgres sink / Neon / Supabase; `hyperdrive` mode: Hyperdrive TCP pool when configured; `disabled` mode: marks nothing synced and preserves rows).
  4. On success: marks `synced_at = now` + advances `wal_sync_state.last_synced_seq`.
  5. On failure (Postgres offline/5xx/timeout): increments `sync_attempts`, records redacted `last_error`, leaves `last_synced_seq` **unchanged**, and retries on subsequent 5-minute Cron runs or manual Admin **"Sync Now"**.
  6. **Conditional flush (`0 * * * *` hourly Cron):** Deletes aged rows from flushable tables (`messages`, `request_logs`, `telemetry_events`, `audit_logs`, `wal_outbox`, expired `threads`) **strictly where `synced_seq IS NOT NULL AND synced_seq <= last_synced_seq AND created_at < now - d1_flush_after_days`** when WAL archive sync is enabled (or, when `app_settings['postgres_sync.mode'] === "disabled"` by default, deletes expired threads in bounded hourly batches). Live tables (`users`, `admin_allowlist`, `prompts`, `prompt_versions`, `app_settings`, `encrypted_secrets`, active `sessions`, active `byok_credentials`, today's `credit_balances`) are **never age-flushed**.
  7. **Explicit WAL Allow-List (Security Boundary):** Only `threads`, `messages`, `compactions`, `request_logs`, `telemetry_events`, `audit_logs`, `prompts`, `prompt_versions`, `app_settings`, `exported_repos`, and non-secret `users` display metadata are ever enqueued into `wal_outbox`. **`sessions`, `oauth_states`, `byok_credentials`, `otlp_destinations`, and `encrypted_secrets` are strictly excluded** so credentials/hashes/collector configs never replicate out of D1.

```mermaid
stateDiagram-v2
    [*] --> Idle: "wal_sync_state initialized"
    Idle --> Syncing: "5-minute Cron (*/5 * * * *) or Admin Sync Now"
    Syncing --> Idle: "batch ACKed"
    Syncing --> Backoff: "Postgres error / timeout (seq unchanged)"
    Backoff --> Syncing: "next 5-minute Cron or Admin Sync Now"
```

---

## 7. Hot-Swappable Provider Config Resolution Order

```mermaid
flowchart LR
    A["Request Needs Config"] --> B{"D1 Override Set?"}
    B -->|"Yes (app_settings / encrypted_secrets)"| C["Validate URL / Schema (assertSafeHttpsUrl)"]
    B -->|"No"| D{"Worker Env Secret / Var Set?"}
    D -->|"Yes"| C
    D -->|"No"| E["Fail Closed (Typed ConfigError + requestId)"]
    C --> F["Use Config"]
```

*(Bootstrap exception: `CREDENTIAL_ENCRYPTION_KEY`, `API_AUTH_SECRET`, and fallback `OAUTH_DISCORD_*` env secrets cannot be removed via the UI so admin recovery always remains possible.)*

### 7.1 SSRF, Prompt Injection, Response Sniffing & Redaction Hardening
* **`assertSafeHttpsUrl(rawUrl, allowLocalInDev)`:** Enforced on all Admin-configurable base URLs (`oauth_providers.*Url`, `HOSTED_AI_BASE_URL`, `PRISM_BASE_URL`, `TTS_BASE_URL`, `MODERATION_BASE_URL`, `otlp_destinations.endpoint_url`, `POSTGRES_SYNC_URL`) and `redirectUri` (must match `APP_ORIGIN`). Requires `https://`, port `443`, no URL credentials (`user:pass@`), blocks IP literals, loopback, link-local, and private ranges, and uses `redirect: "manual"` on token/info/secret-bearing `fetch` calls.
* **Prompt XML-Tag Spoofing Defense:** User messages are sent strictly as `role: "user"` (never concatenated into `role: "system"`). Dynamic `{{var}}` substitutions inserted inside `<context>...</context>` XML tags are HTML/XML-escaped (`&`, `<`, `>`).
* **Safe Audio & Artifact Proxy Headers:** `tts` sends allow-listed `Content-Type` (`audio/wav` or `audio/mpeg`), `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`; Artifact reads send `text/plain; charset=utf-8` (or `application/json`), `X-Content-Type-Options: nosniff`, and `Content-Disposition: attachment` on downloads.
* **`request_logs` Bound:** Cap `debug_json` at `<= 4 KB` after redaction; never store request bodies on unauthenticated `401`/`403`/`404` floods.
* **Strict CSP `connect-src`:** `'self'` plus exact `https://*.artifacts.cloudflare.net` (only if direct browser push passes Slice 0 CORS spike) — no broad `https:` wildcard.

All swappable boundaries, `ConfigFieldSchema` specs, `StorageRepos`, `CreditLedger`, `MaintenanceJob`, and extension recipes are documented in [MODULARITY.md](MODULARITY.md).

---

## 8. Wrangler Configuration (`wrangler.jsonc` Blueprint)

Includes `d1_databases`, `artifacts`, `crons: ["*/5 * * * *", "0 * * * *"]`, `observability` (logs + traces `true`), `assets` (`run_worker_first: ["/api/*", "/auth/*"]`), and zero hardcoded secrets or personal provider IDs. Full env var list lives in [`.env.example`](../.env.example).

*(No hardcoded `/v2` in `openai-compat.ts` or `openai-moderation.ts`; `HOSTED_AI_BASE_URL`, `PRISM_BASE_URL`, `TTS_BASE_URL`, and `MODERATION_BASE_URL` carry any version prefix.)*

---

## 9. Cloudflare Workers Free 50-Subrequest Budget & Action Completion

Workers Free enforces a **50-subrequest limit per invocation** (and 128 MB isolate RAM). Every action is bounded, completes cleanly before the next turn starts (guarded by `Idempotency-Key` `in_progress` lock), and **never** runs unbounded polling or per-row loops:

| Operation | Subrequest Budget (Worst Case) | Guardrail |
| :--- | :---: | :--- |
| **`POST /api/threads/:id/turn`** | `<= 15` (typical `4–9`) | 1 moderation + 0–1 compaction + 1 Prism + 1 chat (+ max 1 bounded `search_compacted_transcript` hop) + up to `3` platform + `1` user batched OTLP `waitUntil` POSTs + max 1 transient retry. |
| **`POST /api/threads` (+ title)** | `<= 5` | 1 moderation + 1 `sarvam-105b` title + 1 batched OTLP. |
| **5-Minute Cron (`*/5 * * * *`) WAL Sync** | `<= 5` | **One batched HTTP request** per Cron run (never 1 call per row). |
| **Hourly Cron (`24h Git` expiry)** | `<= 2` (D1 only) | Marks up to **`<= 20` expired `exported_repos` rows** as `status = 'expired'` in D1 per run (`src/worker/maintenance.ts`) without deleting Cloudflare Artifacts repositories; remaining expired rows drain next hour. |
| **Slice 2 `Document AI` ingest** | `1` submit / `1` per poll | **Never** `while`-poll inside one Worker request; return `jobId` and let browser poll with backoff. |

---

## 10. Authoritative File-Size Limits & Whitelisted File Types

All checks execute client-side for UX **and** server-side before parsing, forwarding, or persisting (streaming byte-count check *before* `JSON.parse()` to protect the 128 MB Worker isolate).

| Surface | Whitelisted Types / Validation | Max Size / Count |
| :--- | :--- | :--- |
| **Stored / Exported Text & Docs (Slice 1)** | `.md`, `.json`, `.txt`, `.log`, `.diff` (valid UTF-8, **no** null bytes or binary magic headers even if renamed) | `256 KB`/file, `5 MB`/bundle or repo, `100` nodes, `300` edges, `500` lines/diff, `2,000` lines/export *(defaults; configurable in `app_settings`)* |
| **Chat Message Input & Turn Body** | UTF-8 plain text / Markdown (`message`) + optional `attachmentContext` chip | `32 KB`/turn message · `64,000` chars `attachmentContext` · `128 KB` turn JSON body |
| **Model Output Budget (`max_tokens`)** | Model-aware defaults in `src/shared/reasoning.ts` (retry once without `reasoning_effort` on HTTP `400` mentioning `"reasoning"`) | `16,384` for `glm-5.3` (clamped `<= contextLength / 2`) · `4,096` default |
| **TTS Input (`Bulbul`)** | UTF-8 text | `2,000` chars |
| **Prompt Version (`prompts`)** | UTF-8 Markdown + XML role tags | `64 KB`/version |
| **JSON Import (`import-json`)** | `.json` (strict schema + nested path/extension checks) | `5 MB` HTTP body |
| **Doc Intelligence Upload (transient only)** | `.pdf` (`%PDF-`), `.png` (`89 50 4E 47 0D 0A 1A 0A`), `.jpg`/`.jpeg` (`FF D8 FF`) — **magic bytes mandatory**, raw binary discarded immediately after extraction; PDFs `>20` pages trimmed client-side to pages `1–20` via lazy-loaded `src/client/components/workspace/pdf-trim.ts` (`pdf-lib`); upstream page-limit HTTP `400`/`422` maps to `PAGE_LIMIT_EXCEEDED`; 23 BCP-47 languages (`en-IN` + 22 scheduled Indian languages) | `21 MiB` streaming multipart cap · `20 MB`/file Sarvam multipart (`20`-page request cap) · `10 MB`/file Azure raw binary upload · `1` file/job · `64K` extracted chars |
| **Audio Upload (Slice 2 `Saaras`, transient only)** | `.wav`/`.webm`/`.ogg`/`.mp3` (magic bytes checked, discarded after STT) | `5 MB`, `<= 30s` |

**Explicitly blocked everywhere:** `.svg` (XSS vector), `.html`/`.htm`, `.js`/`.ts`/`.py`/`.rs`/`.yaml`/`.yml`/`.toml`, `.sh`/`.bat`/`.ps1`/`.exe`, `.zip`/`.tar`/`.gz`, and Office XML formats (`.docx`/`.xlsx`/`.pptx`) unless an XML-hardened parser is added later.

---

## 11. Per-Model Compaction Calculation

Compaction threshold is computed **dynamically on every turn** from the currently selected model's context window (looked up from `/models` metadata or `src/worker/compaction.ts`, Admin-editable):

```ts
thresholdTokens = Math.min(
  Math.floor(compactionContextRatio * activeModel.contextWindow),
  compactionMaxTokens,
);
```

| Active Model Context Window | `0.90 * window` | Effective Trigger (`max = 600K`) |
| :---: | :---: | :---: |
| `32K` (e.g., `sarvam-105b-conversations`) | `28,800` | **`28,800` tokens** |
| `128K` (e.g., `sarvam-105b`) | `115,200` | **`115,200` tokens** |
| `200K` | `180,000` | **`180,000` tokens** |
| `1M` | `900,000` | **`600,000` tokens** *(capped)* |
| **Unknown model metadata** | fallback `32,768` | **`29,491` tokens** *(safe conservative default; never assumes 1M)* |

* **Model Selection & Turn-Only Trigger:** Compaction always runs using the **thread's currently selected active model** (no separate `COMPACTION_MODEL`). Switching models (for example, from `1M` to `128K` while at 300K active tokens) does **not** trigger compaction immediately; compaction is evaluated and executed **only when the user sends a prompt**. Once compaction completes synchronously, the agent continues generating the response to that prompt in the same turn.
