# ADR-0006: On-Demand 24h Browser `isomorphic-git` Export and Anti-Abuse Limits

**Status:** Superseded  
**Date:** 2026-12-25  

> **Supersession Note:** Browser-side `isomorphic-git` packing was superseded by the shipped server-side Git packfile push in `src/worker/git-pack-push.ts` and `src/worker/routes/workspace/git-export.ts`, and hourly maintenance marks expired `exported_repos` rows in D1 (`src/worker/maintenance.ts`) without calling Cloudflare Artifacts delete APIs. The original historical decision is preserved below.

## Context
Cloudflare Artifacts Free tier allows `1,000 ops/day`, `1,000 repos/account`, `32 MB/repo`, and `100 MB total`, with **no built-in retention expiry**. Furthermore, `env.ARTIFACTS` cannot pack Git commits directly, packing inside a Worker risks hitting the **10 ms CPU cap**, and plain text extensions alone do not stop users from abusing the platform to host large code repositories or act as a coding agent.

## Decision
1. **On-Demand Export Only:** Active threads live in D1; Artifacts Git repos are created only on explicit export/checkpoint/branch actions.
2. **Fixed 24-Hour Repo TTL:** Every exported repo expires **24 hours from `created_at`**, purged via an **hourly Worker Cron** (`0 * * * *`). If a user still has the active D1 thread (30d sliding), re-exporting recreates a fresh repo seamlessly.
3. **Browser-Side Packing:** Worker mints a `300s` repo-scoped write token; browser runs `isomorphic-git` commit/branch/non-force push (strip `?expires=` for HTTP Basic Auth password; keep full string for Bearer). Streaming byte-passthrough proxy only if CORS blocks direct push.
4. **Anti-Coding-Agent Guardrails:** Extension allow-list (`.md`, `.json`, `.txt`, `.log`, `.diff`), byte caps (`256 KB`/file, `5 MB`/repo), **line caps** (defaults: `500` lines/diff, `2,000` lines/export — counting `\n`/`\r\n`, configurable via `app_settings`), **per-user export cap** (`5` repos/24h), and zero shell/execution/tool-write loops.

## Consequences
* **Positive:** Total Artifacts footprint stays tiny forever; zero commit spam; zero Worker CPU spent packing Git trees; inherently resistant to coding-agent abuse without banning short dev learning snippets.
* **Negative:** Users expecting permanent Git hosting must clone/pull within 24 hours (displayed prominently in UI).
