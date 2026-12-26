# PrismOar

An interactive skill-learning workspace that pairs natural conversation with a visual decision graph powered by calibrated probabilities, model-agnostic LLM selection, and on-demand, branchable Git snapshots.

> **Status:** Early setup and architecture phase. Core documentation is being finalized before initial implementation.

## What PrismOar Solves

Flat chatbots bury your mental model inside a single scrolling wall of text—making it hard to see which assumptions are ruled in or out, explore alternative branches, or revisit checkpoints later.

PrismOar brings structure to learning:

- **Conversation + Decision Graph:** Chat normally alongside an interactive, low-glare blueprint graph where each route and mode (`diagnose`, `guided_chat`, `quest`) has a distinct visual metaphor.
- **Calibrated System-1 Routing:** Uses Sarvam Prism decision scoring (`noul`, `choice`, `score`) to surface calibrated branch probabilities instead of slow, uncalibrated routing prose.
- **Model-Agnostic & Modular:** Swap models dynamically from any OpenAI-compatible `/models` endpoint, plug in OAuth2/OIDC providers (Discord and GitHub planned), configure document intelligence adapters (Sarvam and optional BYOK Azure Foundry), and manage prompts/settings through modular interfaces.
- **On-Demand Git Snapshots:** Keep fast working state in Cloudflare D1 (30-day sliding retention + JSON export/import) and explicitly export clean, text-and-document-only checkpoints to Cloudflare Artifacts whenever you want branches, diffs, or a `git clone`-able snapshot (24-hour TTL).
- **Edge-First & Observable:** Designed for Cloudflare Workers Free (TypeScript + D1 + SQLite Durable Objects + Artifacts) with multi-destination OTLP observability (for example, Langfuse, Grafana Cloud, Honeycomb, or Axiom), `requestId` debug logs, input moderation, and a local Python/SQLite/Docker parity mirror for core logic review and testing.

## Planned Stack

- **Edge & UI:** TypeScript (strict), React 19, Vite, Tailwind CSS, Hono, `isomorphic-git`, Cloudflare Workers, D1, Durable Objects, Artifacts
- **AI & Observability:** Sarvam Prism, OpenAI-compatible chat/models & `/moderations`, Bulbul TTS, multi-destination OTLP/HTTP JSON (e.g., Langfuse)
- **Local Parity & Tooling:** Python 3.11+ (`pytest`, `mypy --strict`, `ruff`), SQLite, Docker, GitHub Actions (PR CI + manual deploy)

## License

MIT License (license file will be added during initial scaffold).
