# PrismOar — Implementation Plan

> **Execution note:** Tasks are organized for incremental TDD delivery using checkbox (`- [ ]`) tracking. Configure operator parameters in [DESIGN.md §8](DESIGN.md#8-configuration-parameters) before starting implementation.

**Goal:** Build and deploy **PrismOar** (`prismoar.simpnick6703.dpdns.org`) — a modular, hot-swappable Cloudflare Workers Free skill-learning chat and decision-graph engine with D1-backed Markdown/XML-tag prompts (CRUD + GitHub-style split diff), RBAC (`admin` / `user` + server-enforced `"View As User"`), standardized API response envelopes + `requestId` D1 debug store, `API_AUTH_SECRET` auth, hot-pluggable multi-destination OTLP tracing (e.g., Langfuse, Grafana Cloud, Honeycomb, Axiom) with write-only encrypted `Authorization`, WAL-outbox sync to hosted Postgres (5-minute Cron `*/5 * * * *` + outage catch-up + conditional 15–30d flush), operator-hosted input moderation (`omni-moderation-latest` with opt-out toggle), daily INR credit `%` tracking (`100` INR/day, expiry `2026-12-31T23:59:00+05:30`), session-first BYOK (opt-in 15d encrypted D1), automatic `90% / 600K` compaction with searchable archive, one-shot `sarvam-105b` low-effort `<= 5`-word emoji-free titles, on-demand 24h Artifacts Git export, MIT license, local Python/Docker SQLite/Postgres mirror, PR CI, and manual-only CD.

**Architecture:** Strict TypeScript SPA + Static Assets (**0 ms Worker CPU** for `/`, `/privacy`, `/terms`, `/llms.md`, `/robots.txt`, 3 starters) paired with a Hono Worker BFF (`/api/*`, `/auth/*`), scheduled Cron triggers (`*/5 * * * *` WAL sync, `0 * * * *` hourly maintenance), D1 primary store, and on-demand Artifacts Git. Heavy logic runs in browser (10 ms Workers Free CPU cap). Strict Python 3.11+ mirror (`tools/prism_tools/`, zero `Any`) runs inside local Docker sharing `migrations/0001_init.sql` verbatim.

**Tech Stack:** TypeScript (strict, zero `any`), React 19, Vite, custom blueprint CSS, Hono, Vitest, Wrangler 4.x, Cloudflare D1, Cloudflare Artifacts, Python 3.11+ (`pytest`, `mypy --strict`, `ruff`, zero `Any`), Docker, GitHub Actions.

**Spec:** [MODULARITY.md](MODULARITY.md) · [STATE_MACHINES.md](STATE_MACHINES.md) · [DESIGN.md](DESIGN.md) · [ARCHITECTURE.md](ARCHITECTURE.md) · [FEATURES.md](FEATURES.md) · [ADRs](adr/README.md) · [`.env.example`](../.env.example)

---

## Global Constraints

- **No Hardcoded Prompts, Secrets, Limits, or `/v2`:** Prompts live in D1 (`prompts` + `prompt_versions`); secrets/IDs/URLs resolve `D1 encrypted override -> Worker env secret -> fail closed` (see [`.env.example`](../.env.example)). OpenAI-compatible adapters append strictly `/chat/completions`, `/models`, `/moderations`.
- **Standardized Envelope & `requestId`:** Every JSON `/api/*` response returns `{ success, statusCode, responseCode, message, requestId, timestamp, data, error }`; `X-Request-Id` header on all responses; redacted `request_logs` row stored in D1 and linked via `trace_id` to exported OTLP traces.
- **RBAC + "View As User":** Provider-namespaced admin identities `(provider, provider_user_id)` live in D1 `admin_allowlist` (seeded from `INITIAL_ADMIN_IDENTITIES`). Internal `users.id` is decoupled via `user_identities`. Every UI/API check evaluates `effectiveRole`; only `POST /api/admin/view-as/exit` checks `actualRole`. Top-of-page `"Viewing as User"` ribbon with `"Exit"` button shown whenever `preview_role === 'user'`.
- **Multi-Destination OTLP & Gateway Standards:** Propagate W3C `traceId` + `parentSpanId` (+ optional `cf-aig-otel-*` headers); fan out across enabled `otlp_destinations` (default active cap `3`) with strictly write-only encrypted `Authorization`; preserve `thought_signature` across all tool-call shapes; guard `image_url` rejections & concatenated tool-call JSON. See [ARCHITECTURE.md §5](ARCHITECTURE.md#5-multi-destination-otlp-observability--serverless-gateway-standards-srcworkerobservabilityotlp-exporterts).
- **Moderation, Unsaved BYOK & Transcript Search:** Everyone opted in to `omni-moderation-latest` input moderation with settings opt-out for all; unsaved BYOK in per-tab `sessionStorage` (`TODO(security)` XSS note); `FTS5 (BM25)` behind `TranscriptSearchProvider` (`LikeSearchProvider` fallback, D1 `/export` rebuild helper).
- **OAuth Tokens:** Discard vendor OAuth access/refresh tokens on login by default; only persist encrypted tokens if a future plugin declares `requiresOngoingApiAccess: true`.
- **Idempotency & Explicit State Machines:** Every mutation follows the guarded transition matrix in [STATE_MACHINES.md](STATE_MACHINES.md): reusable `withIdempotency` helper (`Idempotency-Key` + SHA-256 request hash + 60s lease + 24h TTL), canonical content-hash no-op guard on Git export (`200 NO_CHANGES_TO_EXPORT`, zero repo/token/quota burn), optimistic locks on prompts/settings, immutable credit terminal states (`settled`/`released`), and version-guarded Postgres replays.
- **Full Modularity:** Every swappable boundary (`AuthProvider`, `ChatProvider`, `DecisionRouter`, `ModerationProvider`, `TtsProvider`, `DocumentIngestAdapter`, `PromptStore`, `TraceExporter`, `ExportAdapter`, `ArchiveSink`, `CreditLedger`, `StorageRepos`, `AuditLogService`, `ModePlugin`, `MaintenanceJob`) uses a narrow registry interface + `ConfigFieldSchema[]` + `healthCheck()`. See [MODULARITY.md](MODULARITY.md).
- **Strict Typing & Style:** Zero `any` (TS), zero `Any` (Python), explicit types, concise docstrings, **zero emojis** in source/comments/auto-generated titles.
- **Workers Free 10 ms CPU & 50-Subrequest Caps:** Static pages bypass Worker; heavy compute runs in browser. Every action is strictly bounded inside the **50-subrequest limit** (turn `<= 14` with up to `3` active OTLP destinations, WAL Cron sends **1 batched POST**, hourly Cron expires `<= 20` Git export rows/run in D1, async Doc AI polls from browser — [ARCHITECTURE.md §9](ARCHITECTURE.md#9-cloudflare-workers-free-50-subrequest-budget--action-completion)) and finishes before next turn unlocks.
- **File Sizes & Whitelists:** Enforced client-side and server-side (streaming byte check before `JSON.parse()`): `.md`/`.json`/`.txt`/`.log`/`.diff` only (UTF-8, no null/binary headers; `256 KB`/file, `5 MB`/bundle, `32 KB`/chat turn, `2,000` TTS chars, `64 KB`/prompt); Slice 2 uploads `.pdf`/`.png`/`.jpg` with mandatory magic bytes (`21 MiB` streaming multipart cap, `20 MB` Sarvam file cap, `10 MB` Azure file cap in `src/shared/doc-intel.ts`, transient only, `.svg`/`.html`/archives/scripts blocked — [ARCHITECTURE.md §10](ARCHITECTURE.md#10-authoritative-file-size-limits--whitelisted-file-types)).
- **Per-Model Compaction:** Dynamic `min(floor(0.90 * model.contextWindow), 600_000)` using the **thread's currently selected model** (no separate `COMPACTION_MODEL`). Evaluated and executed **only when the user sends a prompt** (never eagerly on model switch); compaction finishes synchronously before the reply call in the same turn ([ARCHITECTURE.md §11](ARCHITECTURE.md#11-per-model-compaction-calculation)).
- **Database-Backed Runtime Config:** `credits.daily_limit_inr`, `credits.expires_at`, `postgres_sync.mode`, `observability.max_active_destinations`, and `audit.user_log_enabled` live in D1 `app_settings`; OTLP destinations live in `otlp_destinations` with write-only encrypted `Authorization` values in `encrypted_secrets` (`otlp.<id>.authorization`, returning `hasAuth` boolean only); `doc_intel_provider` lives per-user in `user_preferences`. Bootstrap API secret uses `SARVAM_API_KEY`.
- **Dual-Scope Audit Logs:** Append-only redacted `audit_logs` written atomically inside mutation batches (`diff_json <= 2 KB`, secrets show `last4` only). Admins view all admins' actions; users view only their own behavior/account/data mutations in Settings, modularly gated by `audit.user_log_enabled`.
- **Safe WAL Flush:** Never flush unsynced D1 rows when Postgres is offline (`synced_seq <= last_synced_seq` AND age > `d1_flush_after_days`). Never age-flush live config/identity/prompt/settings tables.
- **Cookies & CSRF:** `__Host-session` (`HttpOnly; Secure; SameSite=Lax; Path=/`, no `Domain`), `__Host-csrf`, exact `Origin` + `X-CSRF-Token`, plus constant-time `Authorization: Bearer <API_AUTH_SECRET>` for programmatic clients.
- **CI/CD & License:** `ci.yml` on `pull_request` -> `main` and `staging`; `deploy.yml` **`workflow_dispatch` ONLY**; **MIT License**.
- **Local Dev/Test:** Bind strictly to `127.0.0.1` / `localhost`, never `0.0.0.0`.
- **Observability:** Wrangler `observability` (logs + traces `true`) + hot-pluggable multi-destination OTLP `waitUntil` exporter (redacted, write-only encrypted `Authorization`).

## Review Focus

1. **`"View As User"` privilege bypass & last-admin lockout:** Admin with `preview_role = 'user'` MUST get `403` on `/api/admin/*` (except `/view-as/exit`); deleting the final `admin_allowlist` row MUST fail `409`. -> **Task 3**.
2. **Prompt template injection & split-diff edge cases:** Unknown `{{var}}` placeholders left escaped (no `eval`/exec); XML role tags rendered safely without raw HTML XSS; split diff handles empty files, CRLF, and collapsing/expanding unchanged blocks cleanly. -> **Task 6** & **Task 8**.
3. **Secret leakage in `request_logs`, API envelope, and OTLP exports:** Redaction strips `Authorization`, cookies, CSRF, `X-Sarvam-Key`, and `encrypted_secrets` values before D1 write or OTLP push; `encrypted_secrets` routes never return plaintext, and `otlp_destinations` returns `hasAuth: boolean` only (zero characters of `Authorization`). -> **Task 3** & **Task 5**.
4. **WAL Postgres outage + conditional flush data-loss guard:** When Postgres returns `503`/timeout, `last_synced_seq` stays unchanged, backoff triggers, catch-up delivers rows in strict `seq` order on recovery, and hourly flush skips **all** unsynced rows even when older than `d1_flush_after_days`. -> **Task 7** (TS + Python Docker Postgres test).
5. **Credit reserve race, fail-closed expiry/limit, moderation input-only, compaction archive & 24h Git TTL:** Concurrent daily `100` INR reserve never overspends; missing/expired D1 `credits.expires_at` -> `402`; `omni-moderation-latest` screens inputs only; compaction runs on prompt send only with the active model and keeps originals searchable; line/byte caps & `?expires=` stripping enforced identically across TS and Python. -> **Tasks 2, 4, 5, 6**.
6. **Audit log scoping, toggle & redaction:** `GET /api/me/audit-logs` strictly returns `scope='user' AND actor_user_id=session.user_id` and returns `403 AUDIT_VIEW_DISABLED` when `audit.user_log_enabled=false`; `GET /api/admin/audit-logs` returns `403` during `"View As User"`; secret rotations record `last4` only. -> **Tasks 3, 6, 8**.

---

## Planned File Structure

```text
<repo-root>/
  AGENTS.md, README.md, .env.example, .gitignore, .dockerignore
  docs/{README,DESIGN,FEATURES,ARCHITECTURE,MODULARITY,STATE_MACHINES,IMPLEMENTATION_PLAN}.md
  LICENSE, package.json, tsconfig.json, tsconfig.worker.json, tsconfig.test.json, vite.config.ts, vitest.config.ts, wrangler.jsonc
  Dockerfile.tools, docker-compose.yml             # Python + SQLite + optional Postgres profile
  .github/workflows/{ci.yml,deploy.yml}
  migrations/{0001_init.sql,0002_seed_config.sql,0003_fts5_external_content_and_indexes.sql,0004_doc_intel_jobs.sql,0005_messages_uncompacted_partial_index.sql,0006_audit_and_synced_flush_indexes.sql} # Shared by D1 & Python SQLite
  public/{_headers,favicon.svg,llms.md,og-preview.jpg,robots.txt,sitemap.xml,starters/*}
  tools/prism_tools/{__init__,models,db,validator,credits,entropy,protocols}.py
  tools/tests/test_{validator,validator_perf,credits,migrations}.py
  src/
    shared/{api-envelope,cartridge-schema,doc-intel,entropy,format-time,learning-map,learning-map-starter,learning-map-types,line-diff,line-diff-algorithms,runtime-guards,sse-frame-reader}.ts
    shared/modes/{registry,types,mode-ids,diagnose,guided-chat,quest}.ts
    worker/
      {index,env,security,crypto,auth,rbac,d1-rows,idempotency,idempotency-stores,settings-store,credits,compaction,prompts,titles,audit,maintenance,cors,outbound-fetch,http-utils,git-export-guard,git-pack-codec,git-pack-push,git-pkt-line,recent-messages}.ts
      auth/{admin-seed,cookies,oauth,session}.ts
      archive/archive-sink.ts                      # HTTP / Hyperdrive Postgres WAL archive sink
      observability/otlp-exporter.ts               # Multi-destination native fetch OTLP/JSON via waitUntil
      providers/
        auth/{provider,registry,discord,github,generic-oidc}.ts
        ai/{endpoint-url,openai-compat,openai-compat-chat,openai-compat-models,sarvam-prism,bulbul}.ts
        moderation/openai-moderation.ts
        doc-intel/{types,sarvam,azure}.ts
      routes/
        {auth-routes,session-routes,workspace,admin}.ts
        workspace/{account,ai-credentials,doc-intel,doc-intel-helpers,doc-intel-poll,git-export,git-export-artifacts,git-export-db,hosted-credits,models,models-cache,sarvam-settings,thread-import,threads,threads-detail,tts,turn-credits,turn-pipeline,turn-preflight,turn-prepare,turns,workspace-helpers}.ts
        admin/{admins,audit-debug,observability,prompts,settings-secrets}.ts
    client/
      {main,App}.tsx
      {api,routes,starters,minigame,workspace-state,tts-prefs,doc-intel-languages,doc-intel-session,focus-management}.ts
      styles.css
      app/{AppHeader,AppFooter,RouteErrorBoundary}.tsx
      app/{parsers,useAppSession,useWorkspaceLaunch}.ts
      components/
        {AdminConsole,AuthPopover,BlueprintLanding,CircuitMiniGame,CircuitMiniGamePanel,FormField,LegalPages,LiveAnnouncer,PanelHeader,SafeMarkdown,SafeMath,ScrollableRegion,SettingsView,SplitDiffDemo,StatusBanner,StreamingMarkdown,WorkspaceView}.tsx
        {markdown-parser,math-parser,math-symbols,useAccessibleTabs}.ts
        admin/*
        markdown/*
        settings/*
        workspace/*
  tests/{fixtures/*,shared/*,worker/*,client/*}
```

---

## Slice 0 — Spikes, Dual TS/Python Parity & CI/CD

### Task 1: Scaffold, MIT License, `.env.example` Alignment & Slice 0 Spikes
- [ ] Verify toolchain & run dependency safety check before installing packages (React 19, Vite, Hono, Vitest, Wrangler 4.x).
- [ ] Create `LICENSE` (MIT) and `wrangler.jsonc` (`d1_databases`, `artifacts`, `crons: ["*/5 * * * *", "0 * * * *"]`, `observability` logs + traces `true`, `run_worker_first: ["/api/*", "/auth/*"]`, zero hardcoded secrets/IDs). Run `npx wrangler types`.
- [ ] Run Slice 0 spikes: (a) Artifacts `create`/`createToken`/CORS; (b) 5-minute Cron (`*/5 * * * *`) WAL sync on Workers Free; (c) generic OTLP `http/json` trace ingest (e.g., against Langfuse or a local collector); (d) live wire shapes for `${PRISM_BASE_URL}/systemone`, `${HOSTED_AI_BASE_URL}/models`, `/chat/completions`, `/text-to-speech`, hosted `${MODERATION_BASE_URL}/moderations` (`omni-moderation-latest`), and TTS pricing. Record findings in `docs/ARCHITECTURE.md`.
- [ ] TDD: Write failing `tests/worker/health.test.ts` verifying `ApiEnvelope` shape, `X-Request-Id` header, security headers, and `TRACE` -> `405`. Implement `src/shared/api-envelope.ts`, `src/worker/{env,index}.ts`. Verify `npx vitest run tests/worker/health.test.ts && npm run typecheck && npm run build`.

### Task 2: Dual TS + Python/Docker Validator, Starters & CI/CD
- [ ] Create `tests/fixtures/schema-cases.json` (3 modes, text/doc extension allow-list, `.py`/`.rs`/`.yaml`/`.png`/`.zip` rejected, traversal rejected, 256 KB/file, 5 MB/repo, 500 diff / 2,000 export line caps, `\r\n` & single-line checks, cycles).
- [ ] Write failing TS (`cartridge-validator.test.ts`, `entropy.test.ts`, `line-diff.test.ts`) and Python (`tools/tests/test_validator.py`) tests.
- [ ] Implement `src/shared/{cartridge-schema,entropy,line-diff,modes/*}` (client-side split diff + hide-unchanged-lines folding), `tools/prism_tools/{models,validator,entropy,db}.py`, 3 starters in `public/starters/`, `Dockerfile.tools`, `docker-compose.yml` (with optional Postgres profile for Task 7), `.github/workflows/ci.yml` (`pull_request` -> `main` and `staging`), `.github/workflows/deploy.yml` (`workflow_dispatch` ONLY).
- [ ] Verify TS + Python Docker checks pass (`pytest`, `mypy --strict`, `ruff check .`).

---

## Slice 1 — Core Security, RBAC, Config, Prompts, AI, Multi-Destination OTLP & WAL Sync

### Task 3: D1/SQLite Schema, Seed Prompts, `StorageRepos`, Crypto, Pluggable OAuth (`AuthProvider`), RBAC & `"View As User"`
- [ ] Write failing tests (`tests/worker/crypto.test.ts`, `security.test.ts`, `auth-providers.test.ts`, `rbac.test.ts`) covering Review Focus #1 & #3: AAD round-trip + swap failure (bound to internal `users.id`), CSRF/Origin matrix, `__Host-` flags, constant-time `API_AUTH_SECRET` bearer check, **`GET /auth/providers` listing only enabled providers**, **`/auth/:provider/login` + `/callback` working with Discord, GitHub (`read:user`, `User-Agent`, immutable numeric `id`), and a mock generic OIDC provider**, **account linking (`intent='link'` attaches 2nd provider to same `users.id`, rejects `409 IDENTITY_ALREADY_LINKED` when owned by another user, never auto-links by email, blocks `409 LAST_IDENTITY_PROTECTED` & `409 LAST_ADMIN_PROTECTED` on unlink)**, `preview_role='user'` returning `403` on `/api/admin/*` while allowing `/api/admin/view-as/exit`, and redaction in `request_logs`.
- [ ] Author `migrations/0001_init.sql` (with `users.id` UUID, `user_identities`, `oauth_providers`, `oauth_states` with `intent` + `link_user_id`, `admin_allowlist(provider, provider_user_id)` — [ARCHITECTURE.md §3](ARCHITECTURE.md#3-unified-d1--sqlite-schema-migrations0001_initsql-blueprint)) and `migrations/0002_seed_config.sql`.
- [ ] Implement `src/worker/{crypto,security,auth,rbac,d1-rows,settings-store,http-utils}.ts` and `src/worker/providers/auth/{provider,registry,discord,github,generic-oidc}.ts` (reading `OAUTH_<ID>_*` from D1 overrides -> env secrets -> fail closed).
- [ ] Verify local D1 migrations + Python SQLite init + tests + `npm run typecheck`.
  - Security additions tested here: `assertSafeHttpsUrl` blocks `http://`, IP literals, loopback/private CIDRs, URL credentials, non-443 ports, and mismatched `redirectUri` origin; `oauth_states` atomic delete + `__Host-oauth-state` login-CSRF check; fresh 256-bit session rotation on login; `API_AUTH_SECRET` verified via SHA-256 + `crypto.subtle.timingSafeEqual` and scoped strictly to `service` principal (never admin unless `API_AUTH_ALLOW_ADMIN=true`); `debug_json` capped at `<= 4 KB`.

### Task 4: Daily INR Credit `%` Ledger, Dec 31 Expiry & Opt-In 15d BYOK (TS + Python Parity)
- [ ] Write failing TS (`credits.test.ts`) & Python (`test_credits.py`) tests: missing/invalid/expired D1 `app_settings` `credits.expires_at` or `credits.daily_limit_inr` -> `402`, daily UTC `(user_id, usage_date)` rollover (`100` INR/day), atomic concurrent reserve cap, reconcile/release, stale 5m reclaim, BYOK exempt, opt-in 15d encrypted D1 BYOK save/delete, session header never hits D1, and per-user `user_preferences.doc_intel_provider` round-trip.
- [ ] Implement `src/worker/credits.ts`, `src/worker/routes/workspace/sarvam-settings.ts`, `src/client/api.ts`, `tools/prism_tools/credits.py`. Verify TS + Python pass.

### Task 5: Base-URL-Clean Providers, Hosted Moderation, D1 Prompts, Titles, Compaction & Multi-Destination OTLP
- [ ] Write failing TS (`moderation.test.ts`, `providers.test.ts`, `compaction.test.ts`, `otlp-exporter.test.ts`) & Python (`test_moderation.py`, `test_prompts.py`, `test_titles.py`, `test_compaction.py`) tests covering: zero `/v2` appended in code, hosted `omni-moderation-latest` input-only + opt-out toggle + fail-closed `503`, D1 prompt fetch + safe allow-listed `{{var}}` substitution (Review Focus #2), `sarvam-105b` low-effort `<= 5`-word emoji-free title, **dynamic per-model compaction `min(floor(0.90 * ctx), 600_000)` using the active selected model** (`32K`, `128K`, `1M`, unknown fallback; switching `1M (300K) -> 128K` does **not** compact until a user prompt is sent, then compacts synchronously and continues responding) with searchable archive & max 1 bounded search hop, `finish_reason: "length"` -> `reasoning_exhausted`, and multi-destination `OtlpMultiExporter` (fan-out to multiple enabled destinations via `Promise.allSettled`, `3s` timeout, one failing collector never blocks others, graceful no-op when zero enabled, `prismoar.request_id` attribute, secret redaction — Review Focus #3).
- [ ] Implement `src/worker/compaction.ts`, `src/worker/observability/otlp-exporter.ts`, `src/worker/providers/{ai/*,moderation/*,doc-intel/*}`, and Python mirrors in `tools/prism_tools/`. Test XML-escaping of dynamic `{{var}}` substitutions inside `<context>...</context>` (rejecting `</context><role>` spoofing) and fixed allow-listed `Content-Type` + `nosniff` + `no-store` headers on TTS/Artifact proxy responses. Verify TS + Python pass.

### Task 6: User Threads/Exports API + Admin Console API (Prompts CRUD, Hot Settings, Secrets, Debug Lookup, Sync)
- [ ] Write failing tests (`routes-auth.test.ts`, `admin-routes.test.ts`, `idempotency.test.ts`, `git-client.test.ts`, `json-io.test.ts`):
  - **`withIdempotency`:** same key + same hash replays exact `ApiEnvelope` (`replayed: true`, zero double charge/message); same key + different body -> `422 IDEMPOTENCY_KEY_REUSED`; active lease -> `409 REQUEST_IN_PROGRESS`.
  - **No-op Git export:** repeated `POST /api/threads/:id/export-git/prepare` with identical canonical `content_sha256` while linked repo is `active` and unexpired returns `200 NO_CHANGES_TO_EXPORT` (`noOp: true`, zero new repo/token/quota burn); expired repo creates anew.
  - Prompts CRUD + duplicate content-hash no-op save + optimistic lock `409 VERSION_CONFLICT` on stale publish.
  - **Audit logs:** atomic append in same D1 batch (skipped on `NO_CHANGES`), redacted `diff_json <= 2 KB` (`last4` only for secrets), `GET /api/admin/audit-logs` returns all admins' actions (`403` in `"View As User"`), `GET /api/me/audit-logs` scopes strictly to `scope='user' AND actor_user_id=session.user_id` and enforces `audit.user_log_enabled` (`403 AUDIT_VIEW_DISABLED`).
  - Write-only `PUT /api/admin/secrets/:key` returning `last4` only; **`/api/admin/observability/destinations`** CRUD + `/test` probe (`assertSafeHttpsUrl`, header deny-list blocking `authorization`/`cookie`/`host`, active cap `422 OTLP_LIMIT_REACHED`, omitting `authorization` on `PATCH` preserves secret, `GET` returns `hasAuth: boolean` only — zero characters, `audit_logs` records `authChanged` bool only); `GET /api/admin/debug/:requestId` redacted record + trace ID; user ownership isolation; 24h fixed Artifacts Git TTL + 5/24h cap + `?expires=` stripping + `NOT_FOUND` re-export; JSON import `import_hash` dedupe.
- [ ] Implement `src/worker/{idempotency,audit,git-export-guard,git-pack-push}.ts`, `src/worker/routes/{workspace,admin}.ts`, `src/worker/routes/workspace/{threads,git-export,thread-import,turns,tts,doc-intel,account}.ts`, `src/worker/routes/admin/{admins,audit-debug,observability,prompts,settings-secrets}.ts` (including `/api/me/audit-logs`, `/api/admin/audit-logs`, `/api/admin/modules`, `/api/admin/modules/health`, `/api/admin/oauth-providers`, `/api/admin/jobs/:jobId/run`), and `src/client/{api,workspace-state}.ts`. Verify pass & `npm run typecheck`.

### Task 7: WAL Outbox Sync (5-Minute Cron `*/5 * * * *`), Outage Catch-Up & Conditional Flush
- [ ] Write failing tests covering Review Focus #4: atomic D1 write + `wal_outbox` enqueue, batched 5-minute Cron sync, outage leaves `last_synced_seq` unchanged, catch-up delivers missed rows in strict `seq` order on recovery, conditional flush deletes aged synced rows (`> d1_flush_after_days`) **while sparing all unsynced rows and all live config/identity/prompt tables** when WAL sync is enabled (and deletes expired threads in bounded hourly batches when WAL sync is disabled by default).
- [ ] Implement `src/worker/maintenance.ts` and `src/worker/archive/archive-sink.ts`, wire `scheduled()` Crons in `src/worker/index.ts` (`*/5 * * * *` WAL sync, `0 * * * *` hourly flush & TTL purge), and keep parity modules in `tools/prism_tools/`. Assert `WAL_REPLICATED_TABLES` strictly excludes `sessions`, `oauth_states`, `byok_credentials`, and `encrypted_secrets`. Verify TS + Python Docker tests pass.

---

## UI Ideation, Implementation & Manual Release

### Task 8: Stitch/Figma -> Juice Low-Glare Blueprint UI, Admin Console, Split Diff Viewer & Legal Pages
- [ ] Finalize screen designs in **Figma / Stitch** (low-glare blueprint aesthetic + corner straight-line alignment board mini-game), with visual polish prior to release.
- [ ] Write failing tests (`minigame.test.ts`, `inspector-xss.test.ts`, `split-diff-ui.test.ts`): mini-game zero `fetch`; XSS-safe Markdown/XML prompt preview; split diff renders side-by-side and collapses/expands unchanged lines accurately.
- [ ] Implement `public/{robots.txt,llms.md}`, learner components (`BlueprintLanding`, isometric `ProbabilityRampTile`, `FileStackDeckTile`, `CommitPlayScrubberTile`, `CircuitMiniGame`, `ThreadSidebar`, `GraphCanvas` with distinct per-mode metaphors + colorblind-safe hue/stroke/icon encoding, `ChatPane`, `NodeInspector`, `ByokSettingsDrawer` **including Connected Accounts Link/Unlink card for Discord/GitHub, per-user `doc_intel_provider` selector, and `AuditLogView` tab gated by `features.userAuditLogEnabled`**, `LegalPages`, dynamic OAuth login buttons from `GET /auth/providers`, idempotent `"Exported — no changes"` Git button state), and Admin Console (`AdminConsole`, `PromptsManager`, `SplitDiffViewer`, schema-driven `SettingsManager` reading `ConfigFieldSchema[]` — including `credits.*`, `postgres_sync.mode`, multi-destination **Observability / OTLP Destinations** manager with write-only `Authorization` replace/clear inputs + custom headers/resource metadata + Test button, `audit.user_log_enabled`, OAuth provider CRUD, module health indicators — `DebugLookup`, `AuditLogsPanel` showing all admins' actions, `SyncStatusPanel`, top **`"Viewing as User"` ribbon + `"Exit"`** button). Include copyable `Request ID` chips on error banners.
- [ ] Verify: `npx vitest run && npm run typecheck && npm run build`.

### Task 9: Optional Slice 2/3 Plug-Ins, Secrets Setup & Manual Deploy (`workflow_dispatch`)
- [ ] Plug in Slice 2/3 modules only after Slice 1 passes verification (`Mayura`, `Saaras`, `Document AI`, GitHub URL import, `/openapi.json`, cross-graph analytics).
- [ ] Run full Automated Tests & Security Verification Checklist below; populate Worker secrets & GitHub repo secrets from filled `.env`; trigger `.github/workflows/deploy.yml` **manually**.

---

## Verification Plan

### Automated Tests
```bash
npx vitest run
npm run typecheck
npm run build
docker compose run --rm tools pytest
docker compose run --rm tools mypy --strict prism_tools
docker compose run --rm tools ruff check .
npx wrangler d1 execute <DB_NAME> --local --file=migrations/0001_init.sql
npx wrangler d1 execute <DB_NAME> --local --file=migrations/0002_seed_config.sql
npx wrangler d1 execute <DB_NAME> --local --file=migrations/0003_fts5_external_content_and_indexes.sql
npx wrangler d1 execute <DB_NAME> --local --file=migrations/0004_doc_intel_jobs.sql
npx wrangler d1 execute <DB_NAME> --local --file=migrations/0005_messages_uncompacted_partial_index.sql
npx wrangler d1 execute <DB_NAME> --local --file=migrations/0006_audit_and_synced_flush_indexes.sql
```

### Automated Security Check
- **Dependency Audit:** Audit npm and Python dependencies (lockfile review, `npm audit`, `pip-audit` or equivalent scanner) before installing packages in Task 1 / Task 2.
- **Static Security Scan:** Run static security scanning across all newly generated source files; remediate findings and record severity, file, and line number.
- **Security Audit Summary:** After Task 8/9 completes, document findings, remediations, and `TODO(security)` items against the threat model before release.

### Security Verification Checklist
- [ ] `__Host-session` (`HttpOnly; Secure; SameSite=Lax; Path=/`, no `Domain`), `__Host-csrf`, exact `Origin` + `X-CSRF-Token`, constant-time `API_AUTH_SECRET` check.
- [ ] `"View As User"` returns `403` on all `/api/admin/*` routes except `/view-as/exit`; last admin ID cannot be removed.
- [ ] Zero secrets/keys/cookies/CSRF tokens in `request_logs`, `ApiEnvelope`, OTLP attributes, `audit_logs`, or Worker logs; `encrypted_secrets` write-only (`last4` only); `otlp_destinations` strictly returns `hasAuth: boolean` (zero characters of `Authorization`) and rejects secret headers inside `headers_json`.
- [ ] `otlp_destinations` and `encrypted_secrets` excluded from `WAL_REPLICATED_TABLES`; `assertSafeHttpsUrl` + `redirect: "manual"` enforced on every OTLP export and `/test` probe.
- [ ] Zero hardcoded prompts, `/v2` suffixes, secrets, or personal provider IDs in source; `.env` gitignored, `.env.example` clean.
- [ ] Hosted `omni-moderation-latest` screens inputs only, respects opt-out policy, fails closed on outage.
- [ ] Conditional flush never deletes unsynced rows or live config/identity/prompt tables.
- [ ] Strict CSP, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Permissions-Policy`; Markdown/XML/JSON sanitized; zero `dangerouslySetInnerHTML`.
- [ ] Text/doc extensions, binary/null-byte rejection, magic-byte validation (Slice 2), byte caps (`32 KB` turn, `64 KB` prompt, `256 KB` file, `5 MB` bundle, `21 MiB` multipart / `20 MB` Sarvam / `10 MB` Azure transient PDF/image), diff/export line caps, and path traversal enforced identically in TS & Python.
- [ ] Subrequest budgets verified (turn `<= 14` with up to `3` active OTLP destinations, batched WAL sync, hourly Cron Git expiry cap `<= 20` D1 rows, no unbounded polling loops); UI locks turn until action completes.
- [ ] Per-model compaction threshold tested for `32K`, `128K`, `1M`, unknown fallback, active-model execution, and prompt-send-only trigger after switching `1M -> 128K`.
- [ ] Missing/expired D1 `app_settings` `credits.expires_at` or `credits.daily_limit_inr` fails closed (`402`).
- [ ] `audit_logs` strictly scoped (`user` cannot view admin or other users' rows; `audit.user_log_enabled=false` returns `403`), redacted (`last4` only), `diff_json <= 2 KB`, and replicated in `WAL_REPLICATED_TABLES`.
- [ ] Static pages bypass Worker; local dev/test servers bind `127.0.0.1` / `localhost`; `TODO(security)` notes preserved.

### Manual Verification
1. Incognito: corner board mini-game, 3 starters, `/privacy`, `/terms`, `/llms.md`, `/robots.txt`, `/sitemap.xml` load with zero `/api/*` calls.
2. User login: create thread -> `<= 5`-word emoji-free title -> chat + graph + daily `% credits used` -> copy `Request ID` from response/banner -> moderation blocks flagged prompt & opt-out works -> compaction archive search -> JSON export/delete/import -> 24h Git export & re-export.
3. Admin login: verify `requestId` lookup + OTLP trace correlation across configured destinations (including write-only `Authorization` replace/clear & `/test` probe); create/edit XML-tagged Markdown prompt -> inspect **split diff with hide-unchanged-lines** -> publish & rollback; edit a runtime setting live; toggle **`"View As User"`** -> confirm Admin Console & `/api/admin/*` blocked -> click `"Exit User View"`.
4. WAL Postgres sync: verify writes arrive in Postgres on the 5-minute Cron trigger (`*/5 * * * *`); stop local Postgres -> make writes -> restart Postgres -> confirm ordered catch-up & safe conditional flush (zero unsynced loss).
