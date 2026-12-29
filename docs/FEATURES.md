# PrismOar — Feature Catalog & Modular Slices

**Status:** Draft  
**Last Updated:** 2026-12-30  
**Companion Docs:** [DESIGN.md](DESIGN.md) · [ARCHITECTURE.md](ARCHITECTURE.md) · [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md)

---

## Slice 0 — Foundation, Spikes, Parity Tooling & CI/CD

| ID | Feature | Acceptance Criteria |
| :--- | :--- | :--- |
| **F-00** | **Artifacts, Cron WAL Sync & OTLP Spike** | Verify `env.ARTIFACTS` create/token/CORS, 5-minute Cron (`*/5 * * * *`) WAL sync on Workers Free, and generic OTLP/HTTP JSON trace ingestion (tested against an OTLP collector such as Langfuse). |
| **F-01** | **Upstream API & Hosted Moderation Smoke Check** | Confirm live wire shapes for `<BASE>/models`, `/chat/completions`, `<PRISM>/systemone`, `<TTS>/text-to-speech`, and hosted `<MODERATION>/moderations` (`omni-moderation-latest`), plus exact TTS pricing. |
| **F-02** | **TS + Python/Docker Mirror (SQLite + Optional Postgres)** | Mirror validator, credits, moderation, decision router, title sanitizer, compaction, API envelope, prompt templating, and WAL sync logic in Python (`tools/prism_tools/`, zero `Any`) against shared `migrations/0001_init.sql`. |
| **F-03** | **PR CI + Manual-Only CD + `.env.example`** | `.env.example` created (checked in, zero real secrets). `ci.yml` triggers on PRs to `main` and `staging`; `deploy.yml` triggers **strictly via `workflow_dispatch`**. |

---

## Slice 1 — MVP Core

### Public & Learner Experience
* **F-04** Low-glare blueprint landing page (`Stitch MCP + Figma` first, `Juice` later) with playful differentiated route micro-worlds (isometric stacked-tower probability ramp, fanned file-stack deck, tactile `play` commit scrubber, hatched hero type) + optional corner straight-line board mini-game (0 ms Worker CPU).
* **F-05** 3 first-interaction dev/system-designer starters + 3–5 personalized returning suggestions.
* **F-06** MIT license + static `/privacy`, `/terms`, `/llms.md`, `/robots.txt` (0 ms Worker CPU).
* **F-07** Toggleable/split **Chat + Graph** workspace (default `TD` left-map orientation, drag/keyboard-resizable splitters via `PaneResizer`, full wrapped node labels with non-color `[done]`/`[active]`/`[next]`/`[detour]` tags and selected-node inspector bar) with `Sarvam Prism` calibrated routing, model-agnostic `/models` picker with model-aware `max_tokens` (`16,384` for `glm-5.3`, `4,096` default) and `Reasoning Effort` selector, partial-output retention with `Continue` on token-limit `finishReason`, and click-to-play `Bulbul` TTS.
* **F-08** One-time `sarvam-105b` low-effort thread title (`<= 5` words, zero emojis, deterministic fallback).
* **F-09** Automatic conversation compaction (`>= 90%` active model ctx OR `>= 600K` tokens) using the thread's currently selected model; triggers **only when the user sends a prompt** (never on model switch alone), completes first, then continues responding in the same turn, with non-destructive searchable archive.
* **F-10** 30-day sliding history (from `last_activity_at`), idempotent JSON export + deduplicated import, and on-demand 24h fixed-TTL Artifacts Git export (text/docs only, anti-abuse caps, **canonical hash no-op guard** returning `NO_CHANGES_TO_EXPORT` when unchanged).

### Auth, RBAC, Credits, Moderation & BYOK
* **F-11** Plug-in OAuth2/OIDC authentication (`AuthProvider` registry: `/auth/providers`, `/auth/:provider/login`, `/auth/:provider/link`, `/auth/:provider/callback`; **Discord + GitHub built-in**, `read:user` scope on GitHub, immutable numeric IDs, no email auto-linking, **Connected Accounts Link/Unlink** preserving profile/threads/credits under internal `users.id`) + `__Host-session` / `__Host-csrf` + `API_AUTH_SECRET` bearer auth.
* **F-12** Two roles (`admin` / `user`) backed by D1 `admin_allowlist(provider, provider_user_id)` + server-enforced **"View As User"** toggle for admins.
* **F-13** Daily INR credit `%` ledger (`100` INR/day default & expiry `2026-12-31T23:59:00+05:30` stored in D1 `app_settings`, fetched dynamically, hot-configurable in Admin UI, BYOK exempt, fail-closed).
* **F-14** Per-tab `sessionStorage` BYOK default + opt-in 15d AES-256-GCM encrypted save in D1 (`TODO(security)` XSS note).
* **F-15** Operator-hosted input moderation (`omni-moderation-latest`), default opted in with settings opt-out toggle.

### Admin Console, Prompts, Debugging, Observability & WAL Sync
* **F-16** **Schema-Driven Hot-Swappable Admin Console:** Forms rendered dynamically from module `ConfigFieldSchema[]` + `healthCheck()` status indicators; live editing of `app_settings`, `oauth_providers`, write-only `encrypted_secrets`, `admin_allowlist`, `MaintenanceJob` manual triggers, and `"Reset to env default"`. See [MODULARITY.md](MODULARITY.md).
* **F-17** **D1-Backed Prompts CRUD & Split Diff Viewer:** Markdown + XML-like role tags, immutable versioning (`draft` / `published` / `archived`), instant publish/rollback, **GitHub-style split diff viewer** with **hide-unchanged-lines** toggle (client-side, 0 ms Worker CPU), safe preview.
* **F-18** **Standardized API Response Envelope & `requestId` Debug Store:** Every JSON response returns `{ success, statusCode, responseCode, message, requestId, timestamp, data, error }`; redacted debug context stored in D1 `request_logs` searchable by `requestId` in Admin Console.
* **F-19** **Hot-Pluggable Multi-Destination OTLP Tracing:** Lightweight `waitUntil` exporter (`OtlpMultiExporter` + `emitTurnTrace`) covering Admin-configured platform destinations (`otlp_destinations`, max `3` active by default) plus up to `1` optional user-owned custom OTLP destination per signed-in user (`Settings -> Custom OTLP`, mapped via `otlp_destination_owners` + `user_otlp_preferences`, secret stored at `otlp.user.<userId>.authorization`). Emits OpenTelemetry GenAI / Langfuse semantic attributes (`gen_ai.operation.name`, `gen_ai.request.model`, `langfuse.observation.type`, `session.id`, `user.id`, `gen_ai.usage.*`), auto-prefixes `"Basic "` for bare Langfuse keys, defaults both platform and personal destinations to full secret-redacted export (`content: true`), restricts `systemPrompt` strictly to platform destinations (never exported to user-owned destinations), and supports per-user platform opt-out and per-scope field toggles. Graceful no-op when none enabled.
* **F-20** **WAL Sync to Hosted Postgres (5-Minute Cron + Outage Catch-Up + Conditional Flush):** `postgres_sync.mode` (`disabled | http | hyperdrive`) toggled in Admin Console (`app_settings`); D1 `wal_outbox` + 5-minute Cron (`*/5 * * * *`) with outage catch-up + manual Admin `"Sync Now"` + hourly safe age flush (`d1_flush_after_days`, configurable 15–30d+) purging **only synced rows** when WAL sync is enabled.
* **F-21** **Dual-Scope Audit Logs:** Append-only, redacted `audit_logs` capturing every state/config CUD mutation. Admins view **all admins' actions**; users view **only their own behavior/account/data changes** in Settings -> Activity/Audit Log, gated by the modular `audit.user_log_enabled` Admin toggle.

---

## Slice 2 — Extended Plug-In Modules
* `TranslationProvider` (`Mayura`), `SttProvider` (`Saaras`), `DocumentIngestAdapter` (pluggable per-user `user_preferences.doc_intel_provider`: **Sarvam Document AI** with automatic lazy-loaded client-side first-20-page PDF trim via `pdf-lib` + explicit `"Attach to Chat"` composer chip up to `64,000` chars + **Azure Foundry Document Intelligence BYOK plugin** — endpoint + key only; PDF/scan to Markdown/JSON only, discard raw binary, `TODO(security)` AV/CDR note).

## Slice 3 — Platform Extensions
* Public GitHub repo import (SSRF allow-list, text/line caps), `WITH RECURSIVE` cross-graph analytics, per-thread cost/latency charts, extra `ExportAdapter` / `ArchiveSink` plugins, `/openapi.json`.

## Explicitly Out of Scope
* Hardcoded prompts, hardcoded `/v2` prefixes, hardcoded secrets/OAuth IDs/credit caps.
* Automatic Git commits per chat turn; binary media in D1/Artifacts; coding-agent shell/execution loops.
* Flushing unsynced D1 rows when Postgres is offline.
* `any` (TS) or `Any` (Python) type annotations; automatic deployment triggers.
