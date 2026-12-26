# ADR-0005: MVP-First Vertical Slices Over Waterfall

**Status:** Accepted  
**Date:** 2026-12-25  

## Context
Integrating Cloudflare Artifacts, D1 atomic credit accounting, OpenAI-compatible moderation, Discord OAuth, and browser-side `isomorphic-git` sequentially in a waterfall model delays real integration feedback until late in development.

## Decision
Deliver in **MVP-first vertical slices**:
* **Slice 0:** Integration spikes (Artifacts CORS & text-only rules, Sarvam `/v2` + `/moderations` response shapes, TS/Python schema parity, CI/CD scaffolding).
* **Slice 1 (MVP):** Static landing/legal/starter pages, Discord OAuth, credit `%` ledger, session-first BYOK + model picker, moderation gate, 30d D1 history + JSON export/import, chat + graph workspace, one-time thread naming, `Prism` + chat + `Bulbul`, and on-demand Artifacts Git export.
* **Slice 2:** Plug-in `Mayura` translation, `Saaras` STT, `Document AI` PDF-to-text compilation.
* **Slice 3:** GitHub import, `WITH RECURSIVE` cross-graph analytics, per-thread cost breakdown, extra export adapters, `/openapi.json`.

## Consequences
* **Positive:** Surfaces platform edge cases early; keeps a working, testable slice at every milestone.
* **Negative:** Extended modules remain explicitly parked until Slice 1 passes verification.
