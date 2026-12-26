# ADR-0003: Base-URL-Clean Native `fetch` Adapters, `DecisionRouter`, and Model-Agnostic `/models` Picker

**Status:** Proposed  
**Date:** 2026-12-25  

## Context
Hosted and user-supplied OpenAI-compatible gateways expose different base URL prefixes (some end in `/v1`, some in `/v2`, some none). Hardcoding `/v2` inside `/chat/completions`, `/models`, or `/moderations` paths breaks portability. In addition, users must not be locked to a single chat model, and TypeScript/Python codebases forbid `any`/`Any`.

## Decision
1. **No Hardcoded `/v2` in Path Joining:** Append strictly `/chat/completions`, `/models`, and `/moderations` to configured base URLs (trailing slashes stripped). API version prefixes live solely in env/secret base URL values.
2. **Native `fetch` Worker Adapters:** Keep the Cloudflare Worker lean behind narrow interfaces (`ChatProvider`, `DecisionRouter`, `ModerationProvider`, `TtsProvider`). `SarvamPrismRouter` targets `${PRISM_BASE_URL}/systemone` with strict types, docstrings, timeouts, and typed errors (`402` credits vs `429` rate limit vs `5xx`).
3. **Model-Agnostic Picker:** Populate available models dynamically from `GET ${baseUrl}/models` for the active API key. Clamp `max_tokens` against selected plan tier and handle empty `finish_reason === "length"` cleanly (`reasoning_exhausted`).
4. **Python Mirror (`tools/prism_tools/`):** Strict `TypedDict`/`Protocol` (zero `Any`); may use `httpx` or `sarvamai` SDK locally in Docker without touching the Worker bundle.

## Consequences
* **Positive:** Works seamlessly with both direct Sarvam endpoints and custom OpenAI-compatible gateways; zero Node polyfills; strict typing.
* **Negative:** Requires verifying exact `/systemone` response JSON fields and TTS billing unit during Spike F-01.
