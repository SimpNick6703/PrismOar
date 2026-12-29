# PrismOar Documentation Index

**Project:** PrismOar (`prismoar.simpnick6703.dpdns.org`)  
**Status:** Draft  
**Last Updated:** 2026-12-30  

---

## Reading Order

1. **[DESIGN.md](DESIGN.md)** — Product thesis, *Learn a New Skill* starters, chat + decision graph, **RBAC (`admin` / `user`) + "View As User" mode**, **D1-backed Markdown + XML-tag Prompts CRUD & GitHub-style split diff viewer**, **API response envelope & request-ID debugging**, **WAL sync to Postgres (5-minute Cron `*/5 * * * *` + outage catch-up + conditional flush)**, anti-coding-agent guardrails, and configuration parameters.
2. **[FEATURES.md](FEATURES.md)** — Modular plug-and-play Slices 0–3, including Admin Console, Prompts CRUD/diff, multi-destination OTLP observability, and Postgres WAL archive.
3. **[ARCHITECTURE.md](ARCHITECTURE.md)** — Client-side offloading audit, native `fetch` multi-destination OTLP exporter, 5-minute Cron (`*/5 * * * *`) WAL sync + hourly conditional flush, unified D1/SQLite/Postgres schema, hot-swappable `app_settings` + `encrypted_secrets`, API envelope, and Python/Docker mirror.
4. **[MODULARITY.md](MODULARITY.md)** — Complete plug-and-play boundary map, `ConfigFieldSchema` schema-driven Admin UI, generic `/auth/:provider/*` OAuth/OIDC recipe, `StorageRepos` / `CreditLedger` / `MaintenanceJob` interfaces, and how-to-extend docs.
5. **[STATE_MACHINES.md](STATE_MACHINES.md)** — Explicit state machines and idempotency contracts across all 15 mutating workflows (`withIdempotency`, no-op Git export detection, credit reservation guards, compaction leases, version-guarded Postgres replays).
6. **[adr/README.md](adr/README.md)** — 16 Architecture Decision Records (`0001`–`0016`).
7. **[IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md)** — Task-by-task TDD plan with TS + Python/Docker parity checks and Security Verification checklist.

---

## Key Decisions Locked

| Area | Locked Decision |
| :--- | :--- |
| **Project Name & Subdomain** | **`PrismOar`** (`prismoar.simpnick6703.dpdns.org`) |
| **Modularity & Extension** | Full plug-and-play registries (`AuthProvider`, `ChatProvider`, `DecisionRouter`, `ModerationProvider`, `TtsProvider`, `PromptStore`, `TraceExporter`, `ExportAdapter`, `ArchiveSink`, `CreditLedger`, `StorageRepos`, `ModePlugin`, `MaintenanceJob`) + schema-driven Admin forms ([MODULARITY.md](MODULARITY.md)) |
| **Roles & Preview** | `admin` (`(provider, provider_user_id)` allow-list in D1, seeded via `INITIAL_ADMIN_IDENTITIES`) and `user`; admin has server-enforced **"View As User"** toggle |
| **Hot-Swappable Admin Console** | Edit OAuth metadata, API keys/URLs (AES-256-GCM encrypted in D1), models, limits, retention/flush days, and prompts live without redeploy |
| **Prompts Management** | Stored in D1 with CRUD API; **Markdown + XML-like role tags**; versioned history; **GitHub-style split diff viewer** with **hide-unchanged-lines** toggle |
| **API Contract & Debugging** | Standard envelope (`success`, `statusCode`, `responseCode`, `message`, `requestId`, `timestamp`, `data`, `error`) + D1 `request_logs` keyed by `requestId` |
| **API Auth** | `__Host-session` + CSRF for browser SPA; `API_AUTH_SECRET` (CF Worker secret, in `.env.example`) for authenticated programmatic API access |
| **Observability** | Hot-pluggable **multi-destination OTLP/HTTP JSON** (`otlp_destinations` for Admin platform collectors + up to `1` user-owned custom destination via `otlp_destination_owners` in Settings); write-only AES-256-GCM encrypted auth header in D1 (update/clear only, never viewable) |
| **Audit Logs** | Append-only redacted `audit_logs` (admins see all admins' CUD actions; users see own behavior/account changes gated by modular `audit.user_log_enabled` toggle) |
| **WAL Postgres Sync** | `postgres_sync.mode` (`disabled \| http \| hyperdrive`) in Admin Console `app_settings`; D1 `wal_outbox` + **5-minute Cron (`*/5 * * * *`)** + manual Admin sync + hourly conditional flush (only synced rows `> d1_flush_after_days` when enabled) |
| **Goal / Starters / Titles** | *Learn a New Skill*; 3 dev/system-designer starters, 3–5 personalized suggestions; `sarvam-105b` low-effort one-shot title (`<= 5` words, no emojis) |
| **Moderation** | Always operator-hosted (`omni-moderation-latest`), input-only, default opted **in** with settings opt-out toggle |
| **Credits & Expiry** | **`100` INR/day** default & expiry **`2026-12-31T23:59:00+05:30`** stored in D1 `app_settings` (fetched dynamically, hot-configurable in Admin UI, BYOK exempt) |
| **Doc Intelligence** | Per-user `user_preferences.doc_intel_provider` (`sarvam` default or BYOK `azure`) |
| **Compaction** | Uses thread's **currently selected model**; triggers **only on prompt send** at `>= 90%` ctx or `>= 600K` tokens, completes before responding; searchable archive kept |
| **Storage & Export** | D1 primary (30d sliding); Artifacts Git on demand (24h fixed from `created_at`, text/docs only) |
| **Runtime, Tooling & CI/CD** | TS on Cloudflare Workers + Python 3.11+ local Docker mirror (same SQLite/D1 schema); PR CI to `main` and `staging`; manual-only CD (`workflow_dispatch`) |
| **License & Legal** | **MIT** + `/privacy`, `/terms`, `/llms.md`, `/robots.txt` |
| **UI Workflow** | Low-glare blueprint visual direction (Figma / Stitch wireframes first, visual polish during implementation) |

---

## Files Created

* [.env.example](../.env.example) — Complete secret/config template (copy to `.env` or `.dev.vars`; never commit real values).
* [.gitignore](../.gitignore) & [.dockerignore](../.dockerignore) — Full ignore rules covering secrets, Python, TS, DBs, virtualenvs, IDEs, and build artifacts.
