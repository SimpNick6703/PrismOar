# ADR-0002: Cloudflare Workers Free, D1 Primary Store, and On-Demand Artifacts Over JVM Graph DBs

**Status:** Proposed  
**Date:** 2026-12-25  

## Context
The deployment target is **Cloudflare Workers Free** under a custom subdomain of `simpnick6703.dpdns.org`. External JVM graph databases (such as ArcadeDB or Neo4j) require persistent RAM, disk, and long-lived server processes and cannot execute within Workers Free's stateless isolates and **10 ms CPU cap**.

## Decision
Split storage and computation cleanly across edge-native Free-tier services:
1. **Cloudflare D1 (Primary Operational DB):** Persists users, sessions, opt-in encrypted BYOK keys (15d TTL), atomic INR credit ledger, threads, text messages, graph state snapshots (30d TTL), and indexed `graph_nodes`/`graph_edges` for bounded `WITH RECURSIVE` queries (`depth < 32`).
2. **Cloudflare Artifacts (`env.ARTIFACTS`):** Used **on demand** for explicit Git exports, checkpoints, branches, and starter imports — never on every chat message.
3. **Browser Engine:** Executes graph layout, pan/zoom, BFS, cycle checks, and entropy math at 60 FPS with 0 ms Worker CPU.
4. **Static Assets:** Serves public pages (`/`, `/privacy`, `/terms`, `/llms.md`, `/robots.txt`, and starter previews) without invoking the Worker.

## Alternatives Considered
* **Self-hosted JVM graph database on a VPS/container:** Adds ongoing infrastructure maintenance, hosting cost, and cold-start latency.
* **Committing every chat turn to Artifacts Git:** Spams commit history, burns daily Artifacts operations unnecessarily, and increases latency.

## Consequences
* **Positive:** Zero always-on server cost, fast edge responses, clean separation between hot DB state (D1) and portable Git exports (Artifacts).
* **Negative:** No native Cypher query language (`WITH RECURSIVE` covers bounded traversal needs); payloads remain strictly bounded to text and documents.
