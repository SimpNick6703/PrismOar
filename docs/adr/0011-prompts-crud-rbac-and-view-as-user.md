# ADR-0011: D1-Backed XML-Tagged Markdown Prompts, RBAC, Hot-Swappable Settings, and "View As User"

**Status:** Accepted  
**Date:** 2026-12-25  

## Context
Prompts, provider configurations, OAuth metadata, API keys, and runtime knobs must be editable live without redeploying the Worker. Two roles are needed (`admin` and `user`), identified by provider-namespaced identities `(provider, provider_user_id)` stored in D1 (never hardcoded), plus a server-enforced way for admins to verify the exact `user` experience.

## Decision
1. **D1 Prompts CRUD & Versioning:** Store all runtime prompts in `prompts` + immutable `prompt_versions` tables (seeded via SQL migration, fetched dynamically from D1). Author in **Markdown** with **XML-like role/section tags** (`<role>`, `<goal>`, `<constraints>`, `<context>`, `<output_format>`), using strict allow-listed `{{var}}` substitution. Provide a client-side **GitHub-style split diff viewer** with a **"hide unchanged lines"** toggle (0 ms Worker CPU).
2. **RBAC & D1 Admin Allow-List:** Store provider-namespaced admin identities `(provider, provider_user_id)` in `admin_allowlist` (bootstrapped via `INITIAL_ADMIN_IDENTITIES` secret, editable in Admin UI, preventing removal of the last remaining admin). Internal `users.id` is decoupled via `user_identities` (see [ADR-0014](0014-pluggable-oauth-and-module-registries.md)).
3. **Hot-Swappable Settings:** Store non-secret config in `app_settings` and write-only secret overrides in `encrypted_secrets` (AES-256-GCM using master `CREDENTIAL_ENCRYPTION_KEY`), resolving `D1 override -> Worker env secret -> fail closed`. Keep `CREDENTIAL_ENCRYPTION_KEY`, `API_AUTH_SECRET`, and fallback `OAUTH_DISCORD_*` env secrets out of UI deletion for lockout safety.
4. **Server-Enforced "View As User":** Persist `sessions.preview_role = 'user'` when toggled by an actual admin. All UI and API permission gates evaluate `effectiveRole`, except `POST /api/admin/view-as/exit` which checks `actualRole`.

## Consequences
* **Positive:** Zero-redeploy iteration on prompts/settings, auditable version diffs, true RBAC simulation for testing.
* **Negative:** Requires one quick D1 lookup per prompt fetch (sub-ms, cacheable briefly per version) and strict redaction rules on secret overrides.
