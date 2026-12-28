import { afterEach, describe, expect, it, vi } from "vitest";
import { okEnvelope } from "../../src/shared/api-envelope.js";
import { parseRecord, parseString } from "../../src/shared/runtime-guards.js";
import { apiFetch, readCookie } from "../../src/client/api.js";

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

  it("returns empty string from readCookie and allows mutating apiFetch when document is undefined", async () => {
    const originalDocument = (globalThis as { document?: unknown }).document;
    delete (globalThis as { document?: unknown }).document;

    try {
      expect(readCookie("__Host-csrf")).toBe("");

      const payload = okEnvelope({
        requestId: "req-nodoc-1",
        data: { ping: "pong" },
        message: "OK",
      });
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      vi.stubGlobal("fetch", fetchMock);

      const result = await apiFetch("/api/ping", parsePingData, {
        method: "POST",
        body: JSON.stringify({ hello: "world" }),
      });
      expect(result.ok).toBe(true);
      expect(result.envelope?.data).toEqual({ ping: "pong" });
      const passedInit = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
      const headers = new Headers(passedInit?.headers);
      expect(headers.get("X-CSRF-Token")).toBeNull();
    } finally {
      if (originalDocument !== undefined) {
        (globalThis as { document?: unknown }).document = originalDocument;
      }
    }
  });

  it("rethrows AbortError when response.json() rejects with an abort error", async () => {
    const abortErr = new DOMException("The operation was aborted.", "AbortError");
    const fakeResponse = {
      ok: true,
      status: 200,
      json: vi.fn().mockRejectedValue(abortErr),
    } as unknown as Response;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(fakeResponse));

    await expect(apiFetch("/api/ping", parsePingData)).rejects.toBe(abortErr);
  });

  it("rethrows when init.signal is aborted while response.json() is pending", async () => {
    const controller = new AbortController();
    const readErr = new TypeError("Body stream interrupted");
    const fakeResponse = {
      ok: true,
      status: 200,
      json: vi.fn().mockImplementation(async () => {
        controller.abort();
        throw readErr;
      }),
    } as unknown as Response;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(fakeResponse));

    await expect(
      apiFetch("/api/ping", parsePingData, { signal: controller.signal }),
    ).rejects.toBe(readErr);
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
