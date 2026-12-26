# ADR-0014: Pluggable OAuth2/OIDC Providers, Decoupled Identities, and Schema-Driven Admin Modules

**Status:** Accepted  
**Date:** 2026-12-25  

## Context
Hardcoding authentication to a single provider (e.g., Discord, `discord_user_id` primary keys in `users` and `admin_allowlist`, and hand-wired Admin settings forms) makes it awkward to add or swap OAuth providers (e.g., GitHub, Google, generic OIDC) or new plugin modules.

## Decision
1. **Parameterized OAuth Registry (`AuthProvider`):** Replace Discord-only routes with `GET /auth/providers`, `GET /auth/:provider/login`, and `GET /auth/:provider/callback`. Providers plug in by supplying callback URI + client ID/secret + endpoint URLs (via `OAUTH_<ID>_*` env vars or Admin Console `oauth_providers` + `encrypted_secrets`).
2. **Provider-Independent Identity:** Use internal UUID `users.id`, link external logins via `user_identities(provider, provider_user_id, user_id)`, and key `admin_allowlist` on `(provider, provider_user_id)`. Bind BYOK AAD to internal `users.id`.
3. **Schema-Driven Admin & Health Checks:** Each registered module (`AuthProvider`, AI/Decision/Moderation/TTS/Prompts/Observability/Export/Archive/Credit/Mode/MaintenanceJob) exports `ConfigFieldSchema[]` and `healthCheck()`. The Admin Console renders forms and status indicators dynamically without per-provider hardcoded JSX.
4. **Shallow Pragmatism:** Use clean static TypeScript registries (`Map<string, Provider>`) + D1 toggles — no dynamic remote code loading or unnecessary layers around pure helpers.
5. **OAuth Access & Refresh Tokens (YAGNI Default):** For login/RBAC, discard vendor OAuth access/refresh tokens immediately after fetching profile info on callback and rely solely on our revocable opaque `__Host-session` cookie (7-day sliding TTL in D1). Only add an encrypted `user_oauth_tokens` store (AES-256-GCM bound to `users.id` AAD + rotation/reuse detection) if a future provider plugin explicitly declares `requiresOngoingApiAccess: true` (e.g., pushing directly to a user's personal GitHub repos).

## Consequences
* **Positive:** Adding GitHub/Google/OIDC login or a new backend module becomes config + one small adapter; full extension steps live in [MODULARITY.md](../MODULARITY.md).
* **Negative:** Requires two small identity tables (`user_identities`, `oauth_providers`) and one generic form renderer component in Admin UI.
