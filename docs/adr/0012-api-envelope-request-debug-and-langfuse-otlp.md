# ADR-0012: Standardized API Envelope, `requestId` D1 Debug Store, API Secret Auth, and Multi-Destination OTLP

**Status:** Accepted  
**Date:** 2026-12-25  

## Context
Debugging distributed AI and edge flows requires consistent responses, correlatable request IDs, vendor-neutral OTLP observability (such as Langfuse, Grafana Cloud, Honeycomb, or Axiom) without locking into one backend, and authenticated API access without hardcoding credentials.

## Decision
1. **Standard API Response Envelope:** Every JSON `/api/*` response returns `{ success, statusCode, responseCode, message, requestId, timestamp, data, error }`, echoing `X-Request-Id` on all responses (including audio streams).
2. **D1 Request-ID Debug Store (`request_logs`):** Record route, method, user/roles (`actual_role`, `effective_role`), status/response codes, latency, `trace_id`, and strictly redacted debug context indexed by `request_id`. Never store secrets, API keys, cookies, or CSRF tokens.
3. **Dual API Authentication:** Browser SPA uses `__Host-session` + `__Host-csrf` + exact `Origin`. Programmatic API clients authenticate with `Authorization: Bearer <API_AUTH_SECRET>` (constant-time SHA-256 check against Worker secret; template in `.env.example`).
4. **Hot-Pluggable Multi-Destination OTLP Exporter & Gateway Interop Standards:** Configure zero or more OTLP/HTTP JSON destinations (`otlp_destinations` table, default active cap `3`, max `5` in `app_settings`) from the Admin Console: `endpoint_url` (SSRF-checked via `assertSafeHttpsUrl`), `auth_header_name` (default `Authorization`), optional non-secret custom headers (`headers_json` with secret-header deny-list), and optional non-secret OTel resource attributes (`resource_attrs_json`). Save each destination's secret credential (`otlp.<id>.authorization`, e.g., `Basic <base64>` for Langfuse or `Bearer <token>` for other collectors) AES-256-GCM encrypted in `encrypted_secrets` as **strictly write-only** (`GET` returns `hasAuth: boolean` only; update or clear only, zero characters ever viewable). Emit traces via native `fetch` (`Promise.allSettled`, `3s` timeout, `redirect: "manual"`) inside `ctx.waitUntil(...)` (no-op when none enabled), propagating W3C `traceId` + `parentSpanId` (and optional gateway headers `cf-aig-otel-trace-id` / `cf-aig-otel-parent-span-id`) so multi-step turns nest under **one parent trace** linked by `prismoar.request_id`. Standardize `thought_signature` round-tripping across all tool-call shapes, handle `image_url` rejections cleanly, and parse concatenated tool-call JSON defensively. Avoid heavy Node OTel SDKs in Workers Free.

## Consequences
* **Positive:** Vendor-neutral observability across multiple OTLP backends simultaneously, write-only credential protection, instant end-to-end debugging from a single `requestId` chip across D1 and any connected collector, and a tiny Worker bundle.
* **Negative:** Must verify OTLP `http/json` payload acceptance during Slice 0 spike (fallback: minimal protobuf encoder), and keep active destination count capped (`<= 3` default) to stay comfortably within Workers Free's 50-subrequest limit.
