# ADR-0001: Unified Learning Chat & Decision-Graph Engine

**Status:** Proposed  
**Date:** 2026-12-25  

## Context
Users want to learn new skills and explore system designs through **natural conversation** as well as **interactive, branching decision graphs** — starting from free-form prompts, personalized suggestions based on history, or curated developer/system-designer starters. Building separate UIs per mode (`diagnose`, `guided_chat`, `quest`) duplicates layout, state, and persistence logic.

## Decision
Build **one** modular engine driven by a shared UTF-8 JSON + Markdown schema and a plug-and-play `ModePlugin` registry:
* `diagnose`: Outage root-cause probing with calibrated probabilities and optional text fix diffs.
* `guided_chat`: Conversational tradeoff exploration synchronized with graph node states.
* `quest`: Branching walkthroughs (e.g., auth/security decisions) where choices shift downstream posture.

Every mode shares the same thread sidebar, toggleable chat/graph canvas, Markdown inspector, and export pipeline.

## Alternatives Considered
* **Chat-only UI:** Loses visual graph state, calibrated decision bars, and structured portability.
* **Graph-only UI (no normal chat):** Prevents free-form questions and open-ended skill learning.
* **Separate apps/routes per mode:** Doubles UI/state maintenance without user benefit.

## Consequences
* **Positive:** New learning modes register cleanly via a single `ModePlugin` file; consistent UX across starters and free-form topics.
* **Negative:** Workspace controls must remain concise so chat and graph complement rather than crowd each other.
