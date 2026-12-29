# ADR-0004: Discord OAuth Secrets, Daily INR Credit `%` Ledger, Dec 31 Expiry, and Session-First BYOK

**Status:** Proposed  
**Date:** 2026-12-25  

## Context
The app provides hosted daily credits (`100` INR/day for initial testing) expiring on `2026-12-31T23:59:00+05:30`, alongside BYOK access exempt from hosted caps. Sensitive OAuth identifiers and keys must never be hardcoded; login providers must remain pluggable ([ADR-0014](0014-pluggable-oauth-and-module-registries.md)).

## Decision
1. **Pluggable OAuth2/OIDC (Discord Default):** Dedicated Discord app configured via `OAUTH_DISCORD_CLIENT_ID`, `OAUTH_DISCORD_CLIENT_SECRET`, and `OAUTH_DISCORD_REDIRECT_URI` (Worker secrets / Admin encrypted overrides) through the parameterized `/auth/:provider/*` registry ([ADR-0014](0014-pluggable-oauth-and-module-registries.md)). Issue `__Host-session` (`HttpOnly; Secure; SameSite=Lax`, no `Domain`) and `__Host-csrf`; verify exact `Origin` + `X-CSRF-Token` on all mutations.
2. **Daily INR Credit Percentage Ledger:** Key `credit_balances` on `(user_id, usage_date)` (UTC YYYY-MM-DD). Store `credits.daily_limit_inr` (`100` initially) and `credits.expires_at` (`2026-12-31T23:59:00+05:30`) in D1 `app_settings` (seeded via migration, fetched dynamically on need, editable in Admin Console), and externalize model rates in `src/worker/credits.ts`, `src/worker/routes/workspace/hosted-credits.ts`, and `src/worker/routes/workspace/turn-credits.ts`. Use atomic reserve-and-reconcile SQL and fail closed (`402 byok_required`) if expiry or limit is missing/invalid/expired. Display **"% credits used"**; exempt BYOK entirely.
3. **BYOK Storage:**
   * **Opt-in 15d save:** AES-256-GCM encrypted in D1 bound to provider-independent internal `users.id` as AAD, 15-day TTL, Cron-purged, deletable anytime.
   * **Default unsaved:** Stored in **per-tab `sessionStorage`** (survives same-tab refresh, cleared on tab/browser close). *Documented `TODO(security)` tradeoff:* keeping a key in `sessionStorage` is readable if XSS occurs (pure React memory avoids storage exposure but clears on refresh); mitigated by strict CSP and zero `dangerouslySetInnerHTML`.

## Consequences
* **Positive:** Daily reset matches real budget expectations; zero hardcoded IDs/limits; strong at-rest encryption for opt-in keys.
* **Negative:** Requires short TTL stale-reservation cleanup on the hourly Cron so crashed requests never strand user credit.
