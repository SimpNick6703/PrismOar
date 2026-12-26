import { afterEach, describe, expect, it, vi } from "vitest";
import { okEnvelope } from "../../src/shared/api-envelope.js";
import { parseRecord, parseString } from "../../src/shared/runtime-guards.js";
import { apiFetch } from "../../src/client/api.js";

function parsePingData(value: unknown): { readonly ping: string } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const ping = parseString(rec["ping"]);
  if (ping === null) return null;
  return { ping };
}

describe("apiFetch runtime envelope validation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns ok=true and typed data when envelope and payload are valid", async () => {
    const payload = okEnvelope({
      requestId: "req-12345678",
      data: { ping: "pong" },
      message: "OK",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );

    const result = await apiFetch("/api/ping", parsePingData);
    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(result.envelope?.data).toEqual({ ping: "pong" });
  });

  it("returns ok=false and envelope=null when response JSON is a malformed envelope", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ success: true, data: { ping: 42 } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );

    const result = await apiFetch("/api/ping", parsePingData);
    expect(result.ok).toBe(false);
    expect(result.status).toBe(200);
    expect(result.envelope).toBeNull();
  });

  it("returns ok=false and envelope=null when response payload fails data parser", async () => {
    const wrongPayload = okEnvelope({
      requestId: "req-12345678",
      data: { ping: 999 },
      message: "Wrong field type",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(wrongPayload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );

    const result = await apiFetch("/api/ping", parsePingData);
    expect(result.ok).toBe(false);
    expect(result.envelope).toBeNull();
  });
});
