import { describe, expect, it, vi } from "vitest";
import {
  buildOtlpTracePayload,
  exportToDestinations,
  type OtlpDestinationConfig,
} from "../../src/worker/observability/otlp-exporter.js";

describe("OtlpMultiExporter", () => {
  it("builds valid OTLP/HTTP JSON payload with redacted sensitive attrs", () => {
    const payload = buildOtlpTracePayload({
      traceId: "0123456789abcdef0123456789abcdef",
      spanId: "0123456789abcdef",
      parentSpanId: "fedcba9876543210",
      name: "prismoar.turn",
      requestId: "req-123",
      startTimeUnixNano: "1700000000000000000",
      endTimeUnixNano: "1700000000500000000",
      attributes: {
        "prismoar.model": "sarvam-105b",
        authorization: "Bearer secret",
      },
    });
    const scopeSpans = payload.resourceSpans[0]?.scopeSpans[0];
    expect(scopeSpans?.spans[0]?.name).toBe("prismoar.turn");
    expect(scopeSpans?.spans[0]?.parentSpanId).toBe("fedcba9876543210");
    const authAttr = scopeSpans?.spans[0]?.attributes.find((a) => a.key === "authorization");
    expect(authAttr?.value.stringValue).toBe("[REDACTED]");
  });

  it("redacts dot-namespaced credential, compound token, and stacktrace attributes", () => {
    const payload = buildOtlpTracePayload({
      traceId: "0123456789abcdef0123456789abcdef",
      spanId: "0123456789abcdef",
      name: "prismoar.turn",
      requestId: "req_otlp_1",
      startTimeUnixNano: "1700000000000000000",
      endTimeUnixNano: "1700000000500000000",
      attributes: {
        "prismoar.model": "sarvam-105b",
        "http.request.header.authorization": "Bearer INERT_CANARY_OTLP_AUTH_7",
        "auth.access_token": "INERT_CANARY_OTLP_ACCESS_8",
        access_token: "INERT_CANARY_OTLP_COMPOUND_9",
        "exception.stacktrace": "Error: INERT_CANARY_OTLP_STACK_10\n    at run (index.ts:10:2)",
        input_tokens: 42,
      },
    });
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain("INERT_CANARY_OTLP_AUTH_7");
    expect(serialized).not.toContain("INERT_CANARY_OTLP_ACCESS_8");
    expect(serialized).not.toContain("INERT_CANARY_OTLP_COMPOUND_9");
    expect(serialized).not.toContain("INERT_CANARY_OTLP_STACK_10");

    const attrs = payload.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.attributes ?? [];
    expect(attrs.find((a) => a.key === "prismoar.model")?.value.stringValue).toBe("sarvam-105b");
    expect(attrs.find((a) => a.key === "input_tokens")?.value.intValue).toBe("42");
    expect(attrs.find((a) => a.key === "http.request.header.authorization")?.value.stringValue).toBe(
      "[REDACTED]",
    );
    expect(attrs.find((a) => a.key === "exception.stacktrace")?.value.stringValue).toBe("[REDACTED]");
  });

  it("fans out with Promise.allSettled, honors cap, and isolates failing sinks", async () => {
    const destinations: OtlpDestinationConfig[] = [
      {
        id: "d1",
        endpointUrl: "https://otlp-a.example.com/v1/traces",
        authHeaderName: "Authorization",
        authHeaderValue: "Basic abc",
        headers: { "x-custom": "1" },
      },
      {
        id: "d2",
        endpointUrl: "https://otlp-b.example.com/v1/traces",
        authHeaderName: "Authorization",
        authHeaderValue: "Bearer def",
        headers: {},
      },
      {
        id: "d3",
        endpointUrl: "https://otlp-c.example.com/v1/traces",
        authHeaderName: "Authorization",
        headers: {},
      },
    ];

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("User-Agent")).toBe("PrismOar/1.0");
      expect(init?.redirect).toBe("manual");
      if (String(url).includes("otlp-a")) {
        return new Response("down", { status: 503 });
      }
      return new Response("ok", { status: 200 });
    });

    const payload = buildOtlpTracePayload({
      traceId: "0123456789abcdef0123456789abcdef",
      spanId: "0123456789abcdef",
      name: "prismoar.test",
      requestId: "req-456",
      startTimeUnixNano: "1700000000000000000",
      endTimeUnixNano: "1700000000100000000",
      attributes: {},
    });

    const results = await exportToDestinations(destinations, payload, 2, fetchMock);
    expect(results).toHaveLength(2);
    expect(results[0]?.ok).toBe(false);
    expect(results[1]?.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("prevents dest.headers and dest.authHeaderName from overwriting User-Agent, Content-Type, or Host", async () => {
    const destinations: OtlpDestinationConfig[] = [
      {
        id: "d-override",
        endpointUrl: "https://otlp-safe.example.com/v1/traces",
        authHeaderName: "user-agent",
        authHeaderValue: "SpoofedAuth/2.0",
        headers: {
          "user-agent": "SpoofedHeader/1.0",
          "content-type": "text/plain",
          host: "evil.example.com",
          "x-tenant": "acme",
        },
      },
    ];

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("User-Agent")).toBe("PrismOar/1.0");
      expect(headers.get("Content-Type")).toBe("application/json");
      expect(headers.get("Host")).toBeNull();
      expect(headers.get("x-tenant")).toBe("acme");
      return new Response("ok", { status: 200 });
    });

    const payload = buildOtlpTracePayload({
      traceId: "0123456789abcdef0123456789abcdef",
      spanId: "0123456789abcdef",
      name: "prismoar.header.guard",
      requestId: "req-789",
      startTimeUnixNano: "1700000000000000000",
      endTimeUnixNano: "1700000000100000000",
      attributes: {},
    });

    const results = await exportToDestinations(destinations, payload, 1, fetchMock);
    expect(results[0]?.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
