# PrismOar — Modularity & Plug-and-Play Extension Guide

**Status:** Draft  
**Last Updated:** 2026-12-30  
**Companion Docs:** [ARCHITECTURE.md](ARCHITECTURE.md) · [DESIGN.md](DESIGN.md) · [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md)

This document defines **every swappable boundary** in PrismOar, how modules register themselves, and the exact steps to plug in a new provider without rewriting core routing or UI code.

---

## 1. Modularity Boundary Map (and Anti-Overengineering Rule)

We isolate **only genuine external or evolving boundaries** behind narrow, strictly typed interfaces (zero `any` in TypeScript, zero `Any` in Python) wired via static registries + D1 config toggles. No dynamic remote code loading, no unnecessary abstraction layers around trivial pure helpers.

| Boundary | Interface | Default Implementation | Plug-In Examples |
| :--- | :--- | :--- | :--- |
| **Authentication / OAuth** | `AuthProvider` | `DiscordAuthProvider`, `GitHubAuthProvider` | Google, generic OIDC / custom OAuth2 |
| **Decision Routing** | `DecisionRouter` | `SarvamPrismRouter` | Rule-based fallback, mock router, alternate classifier |
| **Chat / Model Discovery** | `ChatProvider` | `OpenAiCompatChatProvider` | Any OpenAI-compatible gateway or provider |
| **Input Moderation** | `ModerationProvider` | `OpenAiModerationProvider` | Any `/moderations`-compatible service or no-op stub |
| **Text-to-Speech** | `TtsProvider` | `BulbulTtsProvider` | Other REST TTS providers or disabled stub |
| **Document Intelligence (Slice 2)** | `DocumentIngestAdapter` | `SarvamDocAiAdapter` (with lazy `pdf-lib` first-20-page PDF trim), `AzureFoundryDocIntelAdapter` (BYOK: endpoint + key) | Local text extractor or future OCR vendors |
| **Transcript Search** | `TranscriptSearchProvider` | `Fts5SearchProvider` (BM25) | `LikeSearchProvider` fallback, future `HybridVectorSearchProvider` |
| **Thread Titling** | `ThreadTitleGenerator` | `PromptedTitleGenerator` | Deterministic heuristic-only title generator |
| **Compaction** | `ConversationCompactor` | `PromptedCompactor` | Sliding-window fallback compactor |
| **Prompt Storage** | `PromptStore` | `D1PromptStore` | In-memory fixture store (tests), SQLite mirror |
| **Observability / Tracing** | `TraceExporter` | `OtlpMultiExporter` (D1 `otlp_destinations` + `otlp_destination_owners`, `emitTurnTrace`) | Any OTLP/HTTP JSON backend (Langfuse, Grafana, Honeycomb, Axiom) or no-op stub |
| **Git / Document Export** | `ExportAdapter` | `ArtifactsGitExportAdapter` | Markdown ZIP bundle, GitHub export |
| **Archive Replication** | `ArchiveSink` | `PostgresHttpSink` / `HyperdrivePgSink` | Disabled/local stub, custom HTTPS archive sink |
| **Credit / Quota Policy** | `CreditLedger` | `DailyInrCreditLedger` | Request-count ledger, unlimited self-host mode |
| **Storage Repositories** | `StorageRepos` | `D1StorageRepos` | Python `SqliteStorageRepos` (same SQL schema) |
| **Audit Logging** | `AuditLogService` | `D1AuditLogService` (`audit.user_log_enabled` toggle) | No-op test stub, future SIEM/webhook exporter |
| **Learning Modes** | `ModePlugin` | `diagnose`, `guided_chat`, `quest` | Any new graph/chat workflow mode |
| **Maintenance Tasks** | `MaintenanceJob` | TTL / flush / WAL / reclaim jobs | Additional scheduled cleanup or audit jobs |

---

## 2. How Plug-and-Play Works

### 2.1 Zero-Hardcoded-UI Config via `ConfigFieldSchema`
Every registered module declares its own configuration metadata (`fields: readonly ConfigFieldSchema[]`):
```ts
export interface ConfigFieldSchema {
  readonly key: string;                  // e.g. "oauth.discord.redirect_uri"
  readonly group: string;                // e.g. "auth", "ai", "moderation", "sync"
  readonly label: string;
  readonly kind: "string" | "url" | "number" | "boolean" | "secret" | "select";
  readonly required: boolean;
  readonly lockedFromDelete?: boolean;   // Bootstrap lockout protection
  readonly options?: readonly string[];
  readonly description: string;
}
```
* **Config resolution order:** `D1 app_settings / encrypted_secrets` -> `Worker env secret/var` -> `fail closed` (zero hardcoded credentials or callback URLs).
* **Admin Console renders forms dynamically** from registered `ConfigFieldSchema[]` groups — adding a new module automatically surfaces its settings, enable/disable switch, masked write-only secret inputs, `"Reset to env default"` button, and `healthCheck()` status indicator.

### 2.2 Standardized Module Health Probe
Every external-facing provider implements:
```ts
export interface ModuleHealth {
  readonly moduleId: string;
  readonly status: "ok" | "degraded" | "disabled" | "misconfigured";
  readonly message: string;
  readonly checkedAt: string;
}
```
Exposed in Admin Console (`GET /api/admin/modules/health`), never leaking secret values.

---

## 3. Recipe: Plugging In Any OAuth2 / OIDC Login Provider

Authentication is **never** hardcoded to Discord. All OAuth routes are parameterized:
* `GET /auth/providers` — returns **enabled** providers (`id`, `displayName`, `iconKey`) so the login screen and **Connected Accounts** panel render buttons dynamically.
* `GET /auth/:provider/login` — starts PKCE/state-protected login flow (`intent = "login"`).
* `GET /auth/:provider/link` — requires an active authenticated session + CSRF/Origin check; starts linking flow (`intent = "link"`, `link_user_id = session.user_id`) so the new social attaches to the existing profile without creating a duplicate account.
* `GET /auth/:provider/callback` — validates single-use hashed `state` + `__Host-oauth-state` cookie, exchanges code (`Accept: application/json`, `User-Agent: PrismOar` for GitHub), maps immutable external ID via `mapProfile(rawJson) -> ExternalIdentity`, and either logs in (`intent = "login"`) or links (`intent = "link"`, returning `409 IDENTITY_ALREADY_LINKED` if owned by another user). **Never auto-links by email.**
* `DELETE /api/me/identities/:provider` — unlinks a connected provider (refuses `409 LAST_IDENTITY_PROTECTED` if only 1 identity remains, and `409 LAST_ADMIN_PROTECTED` if removing it would leave zero admins).

```ts
export interface OAuthProviderConfig {
  readonly id: string;                   // "discord", "github", "google", "oidc-custom"
  readonly displayName: string;
  readonly enabled: boolean;
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
  readonly userInfoUrl: string;
  readonly scopes: readonly string[];
  readonly clientId: string;             // From D1 encrypted_secrets or Worker secret
  readonly clientSecret: string;         // From D1 encrypted_secrets or Worker secret
  readonly redirectUri: string;          // e.g. https://<host>/auth/<id>/callback
  readonly usePkce: boolean;
}
```

**Steps to add a new OAuth provider (e.g., GitHub or Google):**
1. Add one small adapter file in `src/worker/providers/auth/<provider>.ts` implementing `AuthProvider` (`mapProfile` + default URLs/scopes + `configFields`) — **or** configure a generic `oauth2-oidc` row in the Admin Console using standard `authorizeUrl`/`tokenUrl`/`userInfoUrl` + JSON field paths (`idPath`, `namePath`, `avatarPath`).
2. Supply `clientId`, `clientSecret`, and `redirectUri` in `.env` / Worker secrets **or** directly in **Admin Console -> Authentication**.
3. Register in `src/worker/providers/auth/registry.ts` (if adding a custom adapter; zero changes required for generic OIDC config entries). The login button appears automatically from `GET /auth/providers`.

**Identity & RBAC Independence:**
* `users.id` is an internal UUID (`usr_<uuid>`), decoupled from any single OAuth vendor.
* `user_identities` maps `(provider, provider_user_id) -> user_id` (enables linking multiple login providers to one account).
* `admin_allowlist` stores `(provider, provider_user_id)` pairs (e.g., `('discord', '<id>')` or `('github', '<id>')`).

---

## 4. Recipes for Adding Other Modules

### 4.1 New Learning Mode (`ModePlugin`)
1. Add `src/shared/modes/<mode>.ts` defining `id`, `label`, `promptSlug`, `validateBundleRules`, `completionRule`, and default starter metadata.
2. Add the matching row to `prompts` via Admin Console (or seed SQL) using Markdown + XML role tags.
3. Register in `src/shared/modes/registry.ts`.

### 4.2 New AI / Moderation / TTS / Observability / Export / Archive Provider
1. Implement the matching interface under `src/worker/providers/<category>/<name>.ts` (strict types, zero `any`, `AbortController` timeout, redacted errors, `configFields`, `healthCheck()`).
2. Add a mirrored `Protocol` implementation under `tools/prism_tools/` if it contains testable business/validation logic (zero `Any`).
3. Register the adapter in `src/worker/providers/auth/registry.ts` (for OAuth providers) or wire it into the corresponding worker module (`src/worker/archive/archive-sink.ts`, `src/worker/observability/otlp-exporter.ts`, or `src/worker/providers/<category>/`) and select/configure it live from Admin Console.

### 4.3 New Maintenance Job (`MaintenanceJob`)
1. Implement the bounded maintenance routine in `src/worker/maintenance.ts`.
2. Wire it into the `scheduled()` handler in `src/worker/index.ts` (`*/5 * * * *` WAL sync and `0 * * * *` hourly cleanup) and expose any manual Admin trigger route as needed.

---

## 5. Python Mirror Symmetry (`tools/prism_tools/`)

Every pluggable boundary carrying business/validation logic (`AuthProviderConfig`, `DecisionRouter`, `ModerationProvider`, `PromptStore`, `CreditLedger`, `ArchiveSink`, `Validator`) has a matching `typing.Protocol` + `TypedDict` contract in `tools/prism_tools/` (zero `Any`), verified in local Docker against shared JSON fixtures (`tests/fixtures/`).

---

## 6. Documentation Requirement for Every New Module

Every added module PR must update:
1. Its entry in the boundary table in `docs/MODULARITY.md` (if introducing a new category or implementation).
2. Required env vars / secrets in `.env.example` (never real values).
3. Any user-visible data forwarding in `/privacy` and `/terms`.
