# ADR-0008: Operator-Hosted Input Moderation (`omni-moderation-latest`) and One-Shot `sarvam-105b` Titling

**Status:** Proposed  
**Date:** 2026-12-25  

## Context
Input screening must always use the operator's hosted OpenAI-compatible moderation service (`MODERATION_API_KEY`, `MODERATION_BASE_URL`, `MODERATION_MODEL_NAME=omni-moderation-latest`) — never user-supplied moderation keys — while trusting the AI provider/gateway for model outputs. Users default to opted **in**, with a settings toggle to opt out. Thread titles must be short, emoji-free, and generated once.

## Decision
1. **Hosted Input Moderation Only:** Call `POST ${trimSlash(MODERATION_BASE_URL)}/moderations` with `Authorization: Bearer ${MODERATION_API_KEY}`, `{ model: "omni-moderation-latest", input: [{ type: "text", text }] }`. Never hardcode `/v2`. Screen **user inputs only**; default `moderation_opt_out = 0` (opted in) for all users, with a settings opt-out toggle via `PATCH /api/settings/preferences` disclosed in `/privacy` and `/terms`. Default `MODERATION_FAIL_MODE=closed`.
2. **One-Shot Thread Titling:** Generate **once** on thread creation via **`sarvam-105b`** with **`reasoning_effort: "low"`**. Sanitize to **at most 5 words**, plain text, **no emojis**, no quotes, no trailing period. Deterministic truncated fallback on error/timeout; manual renames never re-invoke the model.

## Consequences
* **Positive:** Centralized safety screening with zero user friction; predictable, concise thread lists with negligible token cost.
* **Negative:** Allowing opt-out for all users introduces an abuse/policy tradeoff (`TODO(security)`), disclosed clearly in `/privacy` and `/terms`.
