# PrismOar

An interactive skill-learning workspace that pairs natural conversation with a visual decision graph powered by calibrated probabilities, model-agnostic LLM selection, and on-demand, branchable Git snapshots.

> **Status:** Live on Cloudflare Workers at [https://prismoar.simpnick6703.dpdns.org](https://prismoar.simpnick6703.dpdns.org).

## What PrismOar Solves

Flat chatbots bury your mental model inside a single scrolling wall of text, making it hard to see which assumptions are ruled in or out, explore alternative branches, or revisit checkpoints later.

PrismOar brings structure to learning:

- **Conversation + Decision Graph:** Chat normally alongside an interactive, low-glare blueprint graph where each route and mode (`diagnose`, `guided_chat`, `quest`) maps checkpoints, parallel branches, and detours.
- **Calibrated System-1 Routing:** Uses Sarvam Prism decision scoring (`noul`, `choice`, `score`) to surface calibrated branch probabilities instead of slow, uncalibrated routing prose.
- **Model-Agnostic & Modular:** Swap models dynamically from any OpenAI-compatible `/models` endpoint (with per-model `Reasoning Effort` controls and safe `max_tokens` budgets), sign in with active Discord and GitHub OAuth2 providers on `/auth/providers`, configure document intelligence adapters (Sarvam with automatic client-side first-20-page PDF trimming and optional BYOK Azure Foundry), and manage prompts and settings through modular interfaces.
- **On-Demand Git Snapshots:** Keep fast working state in Cloudflare D1 (30-day sliding active window + JSON export/import) and explicitly export clean, text-and-document-only checkpoints to Cloudflare Artifacts whenever you want branches, diffs, or a `git clone`-able snapshot (24-hour TTL).
- **Edge-First & Observable:** Deployed on Cloudflare Workers (TypeScript + D1 + Artifacts + static Assets + cron triggers) with multi-destination OTLP observability (platform collectors plus up to 1 optional user-owned custom OTLP destination per signed-in account, e.g. Langfuse, Grafana Cloud, Honeycomb, or Axiom), `requestId` debug logs, input moderation, and a local Python/SQLite parity mirror in `tools/`.

## Current Stack

- **Edge & UI:** TypeScript (`typescript`, strict), React 19 (`react`, `react-dom`), Vite (`vite`), custom CSS (`src/client/styles.css`), Hono (`hono`), Vitest (`vitest`), Wrangler (`wrangler`), Cloudflare Workers, D1, Artifacts, Assets, and cron triggers
- **AI & Observability:** Sarvam Prism, OpenAI-compatible chat/models and `/moderations`, multi-destination OTLP/HTTP JSON
- **Local Parity & Tooling:** Python 3.12 (`tools/`, with `pytest`, `mypy --strict prism_tools`, and `ruff check .`), SQLite, Docker, GitHub Actions (PR CI on `staging` and `main`)

## Quickstart

1. Install dependencies:
   ```bash
   npm ci
   ```
2. Copy [.env.example](.env.example) to `.dev.vars` (for Wrangler) or `.env` and fill in any optional local secrets.
3. Run the frontend dev server and Worker locally:
   ```bash
   npm run dev
   npm run dev:worker
   ```
4. Run type checks, tests, Wrangler types, and production build:
   ```bash
   npm run cf:types
   npm run typecheck
   npm test
   npm run build
   ```
5. Run the Python parity checks inside `tools/`:
   ```bash
   cd tools
   pytest
   mypy --strict prism_tools
   ruff check .
   ```

## Public Routes and Documentation

- Live app: `https://prismoar.simpnick6703.dpdns.org`
- `/` - Interactive landing page and starter previews
- `/workspace` - Interactive learning map and conversation workspace
- `/diff` - Split diff viewer
- `/privacy` - Privacy policy
- `/terms` - Terms of service
- `/llms.md` - Public route and API summary for crawlers and LLMs
- `/robots.txt` - Crawler access rules
- `/sitemap.xml` - XML sitemap for public indexable routes
- `/api/health` - Unauthenticated health check endpoint
- `/auth/providers` - Active OAuth2 provider discovery (Discord and GitHub)
- `/starters/outage-root-cause-lab.json`, `/starters/system-design-tradeoffs.json`, `/starters/auth-edge-security.json` - Curated starter bundles
- Architecture & design docs: [docs/README.md](docs/README.md)
- Environment template: [.env.example](.env.example)

## License

MIT License ([LICENSE](LICENSE)).
