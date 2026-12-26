# ADR-0007: TypeScript Edge Runtime, Python/SQLite Local Docker Mirror, CI/CD, and MIT License

**Status:** Accepted  
**Date:** 2026-12-25  

## Context
Cloudflare Workers runs TypeScript natively with lower overhead than Python/Pyodide, while a parallel Python 3.11+ mirror enables reproducible local Docker testing and straightforward review of core domain logic against the same D1/SQLite schema. Deployments are manual-only, PRs run CI checks, and the project uses the **MIT License**.

## Decision
1. **TypeScript Edge Runtime:** Strict TypeScript (zero `any`) on Cloudflare Workers Free + React 19 / Vite 6 / Tailwind v4 SPA.
2. **Python 3.11+ Local Docker Parity (`tools/prism_tools/`):** Strict Python (zero `Any`) running in local Docker against a **local SQLite database initialized with the exact same `migrations/0001_init.sql`** used by Cloudflare D1. Mirrors validation, daily INR credit math, moderation client, decision router, compaction trigger, and title sanitization, verified against shared JSON fixtures.
3. **CI/CD:**
   * `.github/workflows/ci.yml`: Runs on `pull_request` to `main` (TS typecheck, Vitest, build, Python `pytest` + `mypy --strict` + `ruff`).
   * `.github/workflows/deploy.yml`: **`on: workflow_dispatch` ONLY** (manual deploy; zero automatic triggers).
4. **License & Public Files:** **MIT License** (copyright notice preserves credit with minimal legal complexity), plus static `/privacy`, `/terms`, `/llms.md`, and `/robots.txt` served with 0 ms Worker CPU.

## Consequences
* **Positive:** Smooth edge performance plus Python reviewability and reproducible Docker tests sharing the exact D1 SQL schema; zero accidental deployments.
* **Negative:** Core rules live in both TS and Python, kept aligned by shared JSON parity fixtures in CI.
