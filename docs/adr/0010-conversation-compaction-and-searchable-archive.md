# ADR-0010: Automatic Conversation Compaction (90% / 600K) with Searchable Archive

**Status:** Proposed  
**Date:** 2026-12-25  

## Context
Long skill-learning conversations eventually exceed model context windows (e.g., 128K on `sarvam-105b`) or balloon token costs. Simply truncating old turns destroys decisions, nuance, and prior context.

## Decision
1. **Dynamic Per-Model Dual Trigger (Prompt-Send Only):** Compute `threshold = Math.min(Math.floor(compactionContextRatio * activeModel.contextWindow), compactionMaxTokens)` (default `0.90` and `600,000`) **when the user sends a prompt** from `/models` metadata or Admin-editable `model-limits.ts` (conservative `32,768` fallback if unknown — never assumes `1M`). Switching models (e.g., `1M` to `128K`) does **not** trigger compaction eagerly; compaction runs **only when a user prompt is sent**, finishes synchronously first, and the agent then continues responding within the same turn. See examples in [ARCHITECTURE.md §11](../ARCHITECTURE.md#11-per-model-compaction-calculation).
2. **Active-Model Compaction:** Execute summarization using the **thread's currently selected active model** (with optional configurable `compaction.reasoning_effort` in `app_settings` when supported by that model), accounted via the daily INR ledger for hosted-credit users (BYOK exempt).
3. **Non-Destructive Searchable Archive:**
   * Persist structured recap (goals, resolved facts, node IDs, open questions) in `compactions`.
   * Keep original older messages in D1 tagged with `compaction_id` (leaving active prompt window while staying inside the 30d sliding thread and JSON exports).
   * Expose bounded transcript search (`GET /api/threads/:id/transcript/search?q=...` and internal agent tool `search_compacted_transcript`) so the model can retrieve exact pre-compaction wording when needed.
   * On compaction failure, degrade gracefully to a recent tail window without deleting any messages.

## Consequences
* **Positive:** Supports very long threads cleanly without losing details; mirrors familiar coding-agent compaction semantics.
* **Negative:** Uses SQLite `FTS5 (BM25)` behind `TranscriptSearchProvider` (`LikeSearchProvider` fallback); D1 `/export` requires dropping, recreating, and rebuilding the `messages_fts` virtual table (see [ARCHITECTURE.md §5.1](../ARCHITECTURE.md#51-compacted-transcript-search-transcriptsearchprovider)).
