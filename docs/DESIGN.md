# PrismOar — Product and System Design

**Status:** Draft  
**Last Updated:** 2026-12-30  
**Project Name:** PrismOar (`prismoar.simpnick6703.dpdns.org`)  
**Core Focus:** Modular Skill-Learning Chat, Decision-Graph Engine, Hot-Swappable Admin Console & WAL-Synced Persistence

---

## 1. Product Thesis

PrismOar pairs **normal conversational skill-learning** with an **interactive decision-graph workspace**, designed from day one to be **modular, hot-swappable, observable, and easy to debug**:
* **Learners (`user` role)** start from free-form input, 3–5 personalized suggestions, or 3 curated developer/system-designer starters. The workspace defaults to **`TD` (left map)** with drag/keyboard-resizable panes, full wrapped node labels with `[done]`/`[active]`/`[next]`/`[detour]` tags and a selected-node inspector bar, `Sarvam Prism` calibrated routing (`noul`, `choice`, `score`), any model from `<BASE_URL>/models` with model-aware `max_tokens` + `Reasoning Effort` controls and partial-output `Continue`, optional `1` custom user-owned OTLP destination in Settings, and `Bulbul` click-to-play audio.
* **Operators (`admin` role)** control nearly everything live from an Admin Console (no redeploy needed): D1-stored Markdown prompts with XML-like role tags & GitHub-style split diffs, encrypted provider API keys & OAuth settings, runtime limits/retention/flush windows, Postgres WAL sync status, hot-pluggable **multi-destination OTLP exporters** (write-only encrypted `Authorization`), and **`requestId`-indexed debug logs** linked directly to OTLP trace IDs.
* **Admins can toggle `"View As User"`** (enforced server-side, not hidden UI alone) to verify the exact learner experience and catch permission or UX bugs.
* **Cloudflare D1** is the hot primary DB, replicating changes in WAL-outbox style via a 5-minute Cron trigger (`*/5 * * * *`, automatic outage catch-up) to a **hosted Postgres** archive before conditionally flushing old **already-synced** rows.
* **Cloudflare Artifacts (Git)** exports portable text/document snapshots strictly on demand (24h fixed TTL from `created_at`).

---

## 2. Roles, Permissions & "View As User" Mode

| Capability | `user` | `admin` (default) | `admin` in `"View As User"` |
| :--- | :---: | :---: | :---: |
| Public landing, mini-game, 3 starters, `/privacy`, `/terms`, `/llms.md`, `/robots.txt`, `/sitemap.xml` | Yes | Yes | Yes |
| Own threads, chat, graph probing, JSON export/import, 24h Git export, BYOK, moderation opt-out | Yes | Yes | Yes |
| Admin Console UI & `/api/admin/*` endpoints | `403` | Yes | **`403`** *(simulated user)* |
| Prompts CRUD / publish / rollback | `403` | Yes | **`403`** |
| Hot-swappable settings, OAuth/API key overrides, admin allow-list | `403` | Yes | **`403`** |
| `requestId` debug lookup & manual WAL Postgres sync | `403` | Yes | **`403`** |
| Admin Audit Log (all admins' CUD actions) | `403` | Yes | **`403`** |
| User Audit Log (own behavior/account CUD actions; gated by `audit.user_log_enabled`) | Yes *(when enabled)* | Yes *(own user rows)* | Yes *(own user rows, when enabled)* |
| Exit `"View As User"` (`POST /api/admin/view-as/exit`) | `403` | N/A | **Yes** *(checks `actualRole`)* |

* **Admin Identity Source:** Provider-namespaced identities `(provider, provider_user_id)` stored in D1 table **`admin_allowlist`** (never hardcoded in source code; e.g., `('discord', '<id>')`). Bootstrapped from Worker secret `INITIAL_ADMIN_IDENTITIES`; editable afterward in the Admin Console (a safety guard prevents removing the last remaining admin). Internal `users.id` is a provider-independent UUID linked via `user_identities`, so additional OAuth providers (GitHub, Google, generic OIDC) plug in simply by providing callback URI + credentials + URLs (see [MODULARITY.md §3](MODULARITY.md#3-recipe-plugging-in-any-oauth2--oidc-login-provider)).
* **Server-Side Enforcement:** Session stores `preview_role` (`NULL` or `'user'`). Middleware computes `effectiveRole = (actualRole === 'admin' && previewRole === 'user') ? 'user' : actualRole`. Every UI element and every API authorization check reads `effectiveRole` — only the explicit `"Exit User View"` route checks `actualRole`.

```mermaid
stateDiagram-v2
    [*] --> User: "login (not in admin_allowlist)"
    [*] --> Admin: "login (in admin_allowlist)"
    Admin --> AdminViewingAsUser: "POST /api/admin/view-as (preview_role='user')"
    AdminViewingAsUser --> Admin: "POST /api/admin/view-as/exit (checks actualRole)"
    AdminViewingAsUser --> AdminViewingAsUser: "/api/admin/* -> 403"
```

### 2.1 Dual-Scope Audit Logs & User Visibility Tradeoff

Distinct from `request_logs` (which tracks HTTP latency, status codes, and errors), **`audit_logs`** is an **append-only, redacted changelog** recording every create/edit/delete operation that alters system state, configuration, permissions, or agent behavior.

| Scope | Logged Events | Visibility |
| :--- | :--- | :--- |
| **`admin`** | `prompts` (create, version save, publish, rollback, delete), `app_settings` (update/reset — including credits, `postgres_sync.mode`, retention/flush, moderation fail mode, `audit.user_log_enabled`), `encrypted_secrets` (set/rotate/delete — `last4` only, never plaintext), `oauth_providers` (create/update/toggle/delete), `admin_allowlist` (add/remove), `view_as` (enter/exit), `maintenance_jobs` (manual trigger) | Every admin sees **all admins' actions**, filterable by actor, resource, action, date, and `requestId`. |
| **`user`** | `thread` (create, rename, delete, JSON import, Git export prepare/delete), `user_preferences` (moderation opt-out toggle, `doc_intel_provider` change), `byok_credentials` (save/update/delete 15d key, preferred model, plan tier — never key material), `user_identities` (link/unlink OAuth provider) | Strictly `scope = 'user' AND actor_user_id = session.user_id`. Excludes noisy per-turn chat messages and ephemeral UI interactions. |

* **Worthiness Assessment (User-Facing Audit Log):**
  * **Benefits:** Explains sudden agent-behavior shifts (e.g., moderation toggled off, Doc AI provider switched, BYOK key rotated, thread deleted) without support tickets; exposes unexpected OAuth link/unlink or credential events for account security; low marginal cost since `audit_logs` already exists for admins (~0 extra Worker CPU).
  * **Risks & Costs:** Minor UI clutter for casual learners; D1 storage growth if noisy events were logged; data-exposure risk if query scoping fails.
  * **Design Decision:** Expose the user audit log inside **Settings -> Activity / Audit Log** (not top-level navigation), **modularly gated by `audit.user_log_enabled`** in `app_settings` (default `true`; disabling in Admin Console hides the tab via `/api/me` and returns `403 AUDIT_VIEW_DISABLED`). Cap `diff_json <= 2 KB`, log durable CUD mutations only, replicate via `wal_outbox`, and purge aged rows only after Postgres sync.

---

## 3. D1-Backed Prompts (Markdown + XML Tags + Split Diff Versioning)

Zero agent prompts are hardcoded in runtime code. Every prompt (chat system prompt, `diagnose` / `guided_chat` / `quest` mode prompts, Prism instructions, thread title generator, compaction prompt, suggestion generator) lives in D1 (`prompts` + `prompt_versions`), seeded initially via SQL migration and hot-swappable from the Admin Console or CRUD API.

### 3.1 Authoring Standard: Markdown + XML-Like Role Tags
Prompts are authored in **Markdown** wrapped in explicit XML-like structural tags to reinforce role boundaries cleanly. *The snippet below is strictly an illustrative structural example — actual prompts seeded in D1 will be substantially richer and tuned iteratively from the Admin Console:*
```markdown
<role>
You are a concise systems-design tutor guiding a developer through a decision graph.
</role>

<goal>
Help the learner isolate root causes and weigh architectural tradeoffs without giving away the answer prematurely.
</goal>

<constraints>
- Keep replies concise and actionable.
- Reference active graph node IDs when relevant.
- Never fabricate logs, metrics, or citations.
</constraints>

<context>
{{active_node_context}}
{{compaction_summary}}
</context>

<output_format>
Respond in clean Markdown. Include at most one focused next-step question.
</output_format>
```
*(Template placeholders like `{{active_node_context}}` are substituted with explicit allow-listed variables — zero `eval` or arbitrary template code execution. Dynamic values inserted inside `<context>...</context>` are XML-escaped (`&`, `<`, `>`) to stop prompt-tag spoofing, and user chat messages remain strictly in `role: "user"`.)*

```mermaid
flowchart LR
    A["D1 Active Prompt (Markdown + XML tags)"] --> B["Allow-Listed Placeholder Check"]
    B --> C["XML-Escape Dynamic Context Vars"]
    C --> D["System Message (role: system)"]
    E["User Input (Moderated)"] --> F["User Message (role: user)"]
    D --> G["ChatProvider Request"]
    F --> G
```

### 3.2 Versioning & GitHub-Style Split Diff Viewer
* Every save creates an immutable version row (`version_number`, `content_md`, `change_summary`, `status`: `draft | published | archived`, `created_by`, `created_at`).
* Publishing atomically switches `prompts.active_version_id` (zero downtime, instant rollback to any prior version).
* **Diff Viewer (client-side, 0 ms Worker CPU):**
  * **Split (side-by-side)** comparison between any two versions (default), plus optional unified view.
  * **"Hide unchanged lines" toggle** collapsing long unchanged stretches to 3 context lines (with expandable `"Show N unchanged lines"` bars), matching GitHub PR diffs.
  * Safe Markdown preview (`SafeMarkdown`, rendering escaped Markdown without raw HTML execution).

---

## 4. Standardized API Envelope & Request-ID Debugging

Every JSON response across `/api/*` uses one deterministic envelope (and every response—including binary audio streams—carries the `X-Request-Id` header):

```json
{
  "success": true,
  "statusCode": 200,
  "responseCode": "OK",
  "message": "Thread created.",
  "requestId": "9f3c7e5a-4b1a-4d6d-9d31-6e2b3f1a8c44",
  "timestamp": "2026-12-25T15:20:01.412Z",
  "data": {},
  "error": null
}
```
Error example:
```json
{
  "success": false,
  "statusCode": 429,
  "responseCode": "DAILY_CREDIT_LIMIT_REACHED",
  "message": "Daily hosted credit limit reached. Add your own API key to continue.",
  "requestId": "a2b91c0d-8e77-40a1-91de-112233445566",
  "timestamp": "2026-12-25T15:20:08.004Z",
  "data": null,
  "error": {
    "code": "DAILY_CREDIT_LIMIT_REACHED",
    "retryable": false,
    "details": { "percentUsed": 100 }
  }
}
```
* **D1 Debug Storage (`request_logs`):** Every request writes a compact row keyed by `request_id` (route, method, user_id, `actual_role`, `effective_role`, `status_code`, `response_code`, `latency_ms`, `trace_id` for OTLP trace correlation, redacted summary/error details, `created_at`). API keys, bearer tokens, cookies, CSRF tokens, and raw plaintext secrets are **strictly stripped** before storage or logging.
* **UI Ergonomics:** Error banners show a compact copyable **`Request ID`** chip; pasting it into **Admin -> Debug Lookup** surfaces the full D1 record, linked telemetry, and `trace_id` for lookup in any connected OTLP backend.

---

## 5. WAL-Style Sync to Hosted Postgres & Conditional Flush

* **Problem:** D1 Free should stay lean, while historical threads, debug records, and telemetry benefit from durable long-term storage in a hosted Postgres database that may occasionally be offline.
* **Design:**
  1. Every tracked D1 mutation atomically appends a change entry (`seq`, `table_name`, `row_pk`, `op`, `payload_json`) to `wal_outbox` inside the same D1 batch.
  2. **5-minute Cron trigger (`*/5 * * * *`)** in `src/worker/index.ts` and `src/worker/maintenance.ts` batches unsynced rows (`seq > last_synced_seq`) and performs idempotent upserts/deletes to Postgres via `src/worker/archive/archive-sink.ts`.
  3. **Outage catch-up:** If Postgres is unreachable, `last_synced_seq` **does not advance**, rows remain unsynced, and retries run with exponential backoff plus a periodic Cron safety net and manual Admin **"Sync Now"** button.
  4. **Safe conditional flush (`d1_flush_after_days`, configurable e.g. `15` or `30` days):** Hourly Cron deletes aged D1 rows (`messages`, `request_logs`, `telemetry_events`, `wal_outbox`, expired `threads`) **only if** they have already been synced to Postgres (`synced_at IS NOT NULL` / `seq <= last_synced_seq`). Live operational tables (`users`, `admin_allowlist`, `prompts`, `prompt_versions`, `app_settings`, `encrypted_secrets`, active `sessions`, active `byok_credentials`, today's `credit_balances`) are **replicated** to Postgres, never age-flushed from D1.

---

## 6. Learning Experience, Starters, Titles & Compaction

* **First-Time Starters (3):** *Outage Root-Cause Lab* (`diagnose`), *System Design Tradeoff Graph* (`guided_chat`), *Auth & Edge Security Walkthrough* (`quest`).
* **Returning Suggestions:** 3–5 personalized paths derived from recent thread metadata.
* **One-Time Auto-Title:** Generated once on thread creation via `sarvam-105b` (`reasoning_effort: "low"`), **max 5 words**, plain text, **no emojis**, deterministic fallback.
* **Automatic Compaction:** Uses the **thread's currently selected active model** (no separate compaction model setting). Triggers **only when the user sends a prompt** — never eagerly upon switching models — when active context reaches `>= 90%` of the selected model's window OR `>= 600K` tokens. Compaction completes synchronously first, and the agent then continues generating the response to the user's prompt within the same turn. Original messages remain in D1 tagged `compaction_id` and searchable via `search_compacted_transcript`.
* **Moderation:** Always operator-hosted (`omni-moderation-latest`), **input-only**, **everyone** opted in by default, and **everyone** has a settings toggle to opt out (disclosed in `/privacy` and `/terms`).
* **Top `"Viewing as User"` Ribbon:** Whenever an admin activates `"View As User"`, render a prominent top-of-page ribbon displaying **`"Viewing as User"`** and an **`"Exit"`** button (calling `POST /api/admin/view-as/exit` checked against `actualRole`).
* **Unsaved BYOK Reload Behavior:** **Per-tab `sessionStorage`** (survives page refresh within the same tab, cleared when the tab/browser closes; opt-in 15d save uses AES-256-GCM encrypted D1 bound to `users.id` AAD). *Documented `TODO(security)` tradeoff:* keeping a key in `sessionStorage` is XSS-readable if an injection occurs, mitigated by strict CSP and zero `dangerouslySetInnerHTML`.
* **Compacted Transcript Search:** **`FTS5 (BM25)`** behind `TranscriptSearchProvider` (with `LikeSearchProvider` fallback and optional Slice 3 `HybridVectorSearchProvider`).
* **Daily Credits:** `100` INR/day default stored in D1 `app_settings` (`credits.daily_limit_inr`, `credits.expires_at` = `2026-12-31T23:59:00+05:30`), fetched dynamically on need, hot-configurable in Admin Console, BYOK exempt, shown as **`% used`**.
* **On-Demand Git Export:** Text/doc-only allow-list (`.md`, `.json`, `.txt`, `.log`, `.diff`), line-capped diffs/exports + `5` exports/user/24h cap, **24h fixed TTL from `created_at`** (recreatable from D1).
* **License & Public Files:** **MIT License** + `/privacy`, `/terms`, `/llms.md`, `/robots.txt`, `/sitemap.xml` served as Static Assets (0 ms Worker CPU).
* **UI Direction — Playful Differentiated Routes & Micro-Worlds:** Inspired by the tactile blueprint aesthetic of `artifacts.cloudflare.app` (**soft and low-glare on the eyes**, muted slate/warm-neutral grid + dark mode toggle). Instead of uniform boxes, each primitive and route gets its own interactive micro-world framed with subtle `Explore` blueprint chrome:
  * **Isometric Stacked-Tower Probability Ramp:** Bar heights and muted gradient shift live from `Sarvam Prism` calibrated probabilities as branches are weighed.
  * **Isometric Fanned File-Stack Deck:** Tilted floating doc/folder tabs previewing `manifest.json`, `graph.json`, `nodes/*.md`, `logs/*.log`, and `patches/*.diff` before Git export.
  * **Tactile `play` Commit / Replay Scrubber Tile:** Steps through checkpoints, branch forks, and compaction points live.
  * **Soft Hatched Oversized Display Type:** Diagonal-hatched background title behind floating hero tiles.
  * **Distinct Per-Mode Route Metaphors (Colorblind-Safe):** `diagnose` = orthogonal circuit traces (amber fault pulses, emerald cleared, dashed unknown); `guided_chat` = isometric tower skyline driven by risk/cost scores; `quest` = layered portal/card deck advancing across layers. Pair muted distinct hues (cobalt, teal, amber, coral, sage) with distinct **stroke patterns** (solid, dashed, braided, stepped) and icons so color is never the sole cue.
  * **Idempotent Button State:** *"Export to Git"* switches to disabled `"Exported — no changes"` whenever canonical bundle hash matches an active unexpired 24h repo ([STATE_MACHINES.md](STATE_MACHINES.md)).
  * **Optional Corner Mini-Game:** 100% client-side, zero login/API/rewards straight-line alignment board game.
  * **Design Sequence:** Initial wireframes and layout exploration in **Figma / Stitch**, followed by visual polish during implementation.

---

## 7. Hot-Swappable Settings & Security Boundary

* **Editable Live in Admin Console (Schema-Driven from `ConfigFieldSchema[]` — [MODULARITY.md §2](MODULARITY.md#2-how-plug-and-play-works)):**
  * Non-secret config (`app_settings` / `user_preferences`): credit limit & expiry (`credits.daily_limit_inr`, `credits.expires_at`), Postgres sync mode (`postgres_sync.mode`: `disabled | http | hyperdrive`), user audit log toggle (`audit.user_log_enabled`), per-user Doc AI provider (`user_preferences.doc_intel_provider`: `sarvam | azure`), retention/flush days, compaction ratio/max tokens/effort, title model/effort, export line/rate caps, WAL batch size, moderation fail mode, active OTLP destination cap (`observability.max_active_destinations`, default `3`), OAuth provider configs (`authorizeUrl`, `tokenUrl`, `userInfoUrl`, `redirectUri`, `scopes`, `enabled`), starter toggles, feature flags.
  * Secret/credential overrides (AES-256-GCM encrypted in D1 `encrypted_secrets` with master `CREDENTIAL_ENCRYPTION_KEY`): per-provider OAuth client ID/secret, hosted AI base URL/key (`SARVAM_API_KEY`), Prism/TTS URLs, Moderation URL/key/model, Postgres sync URL/token, and per-destination **OTLP `Authorization` headers** (`otlp.<id>.authorization` — **strictly write-only: `hasAuth` boolean only, zero characters ever displayed; update/clear only**). (Other overrides use masked `last4` display and `"Reset to env default"` where an env fallback exists.)
* **Never Editable from Admin UI (Bootstrap Safety):** `CREDENTIAL_ENCRYPTION_KEY` and fallback env `OAUTH_DISCORD_*` / `API_AUTH_SECRET` remain in Worker secrets so a bad UI edit cannot permanently lock out admin recovery.

---

## 8. Configuration Parameters

Bootstrap secrets live in [`.env.example`](../.env.example); runtime knobs (`credits.*`, `postgres_sync.mode`, `audit.user_log_enabled`, `otlp_destinations`, and per-user `doc_intel_provider`) live in D1 (`app_settings`, `otlp_destinations`, `encrypted_secrets`, and `user_preferences`):

1. **Abuse Guardrail Caps:** Defaults of `500` lines/diff, `2,000` lines/export, and `5` Git exports/user/24h (configurable via `EXPORT_MAX_DIFF_LINES`, `EXPORT_MAX_TOTAL_LINES`, `GIT_EXPORT_MAX_PER_DAY`, and `app_settings`).
2. **Initial Admin Bootstrap:** Set `INITIAL_ADMIN_IDENTITIES` as comma-separated `<provider>:<provider_user_id>` entries (for example, `discord:<id>`) in `.env` or Worker secrets.
3. **Postgres Archive Sync Mode:** Toggle `postgres_sync.mode` (`disabled` | `http` | `hyperdrive`) inside the Admin Console. `hyperdrive` requires the five `POSTGRES_DB_*` connection fields bound as `env.HYPERDRIVE`; `http` uses `POSTGRES_SYNC_URL` and `POSTGRES_SYNC_AUTH_TOKEN`.
4. **Credits & Multi-Destination OTLP:** Seeded `credits.daily_limit_inr` (`100`) and `credits.expires_at` (`2026-12-31T23:59:00+05:30`) live in `app_settings`; platform OTLP observability destinations (Langfuse, Grafana Cloud, Honeycomb, Axiom, or any OTLP/HTTP JSON collector) are managed in Admin Console -> Observability (`otlp.<id>.authorization`), and signed-in users may configure up to `1` optional personal OTLP destination in Settings -> Custom OTLP (`otlp_destination_owners`, `user_otlp_preferences`, `otlp.user.<userId>.authorization`, strictly write-only, Langfuse `Basic ` auto-prefix, platform opt-out, and per-scope field toggles with full secret-redacted export enabled by default on both platform and personal destinations, while keeping `systemPrompt` strictly platform-only and never sent to user-owned destinations).

---

## 9. Design Guidelines & Visual Verification

These guidelines are mirrored in repo-root [`AGENTS.md`](../AGENTS.md) and checked for drift by `tests/shared/docs-drift.test.ts`.

### Corner Radius and Shapes
1. Use different corner radii for components of different sizes.
2. Adjust inner corner radii based on the outer corner radius and spacing.
3. Do not make all buttons and tags pill-shaped.
4. Keep the corner radius consistent for components of the same type.

### Spacing and White Space
5. Prioritize pixel spacings: `4`, `8`, `12`, `16`, `24`, `32`, `48`.
6. Spacing within a group must be smaller than spacing between groups.
7. Text must not sit flush against card edges.
8. Avoid large areas of pointless white space.

### Alignment and Layout
9. Strictly align headings, body text, icons, and buttons.
10. Standardize icon size, stroke weight, and text spacing.
11. Use indentation to distinguish menu levels.
12. Do not force all content into equal-sized cards.

### Typography and Information Hierarchy
13. Every section needs a clear visual focal point.
14. Avoid bolding all text at once.
15. Secondary text should be de-emphasized while remaining readable (WCAG AA).
16. Highlight key numbers and align numbers consistently.

### Color and Decoration
17. Do not default to blue-purple gradients or glow effects.
18. Do not give every icon a colored background.
19. Reduce nested cards and redundant borders.
20. Keep shadows soft and natural; avoid heavy shadows.
21. Do not rely on color alone to distinguish different states.

### Product Identity
22. Avoid cookie-cutter homepage templates.
23. Choose a design style grounded in PrismOar's engineering-blueprint purpose.
24. Use real content; never fabricate data or features.
25. Keep brand, typography, and interaction style consistent across dark and light themes.

### Mandatory Visual Verification Before Delivery
Before marking any UI or CSS PR complete, open a real browser and capture screenshots across desktop (`1440x900`), tablet (`768x1024`), and phone (`390x844`) in both dark and light themes. Inspect every viewport for corner radius, spacing, alignment, visual focal points, decoration, information density, color/contrast, multi-screen adaptation, and product identity. Fix any defects found and re-capture to confirm before finishing.
