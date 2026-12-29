import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiEnvelope } from "../../src/shared/api-envelope.js";
import worker from "../../src/worker/index.js";
import { clearModelsCatalogCache } from "../../src/worker/routes/workspace.js";
import { resolveAiCredentialsWithAllowlist } from "../../src/worker/routes/workspace/ai-credentials.js";
import { fetchModelsCached } from "../../src/worker/routes/workspace/models-cache.js";

function createModelsMockDb() {
  return {
    prepare(sql: string) {
      const stmt = {
        __sql: sql,
        bind() {
          return stmt;
        },
        async first<T>() {
          if (sql.includes("FROM sessions s")) {
            return {
              token_hash: "tok_models_1",
              user_id: "usr_models_1",
              csrf_hash: "csrf_models_1",
              preview_role: null,
              expires_at: Date.now() + 3_600_000,
              display_name: "ModelsUser",
              avatar_url: null,
              is_admin: 0,
            } as unknown as T;
          }
          return null;
        },
      };
      return stmt;
    },
    async batch(stmts: ReadonlyArray<{ readonly __sql: string }>) {
      return stmts.map(() => ({ results: [], success: true }));
    },
  } as unknown as D1Database;
}

const SAMPLE_UPSTREAM_MODELS = {
  data: [
    {
      id: "sarvam-105b",
      type: "chat",
      access: "public",
      endpoints: ["/v2/chat/completions"],
    },
    {
      id: "sarvam-provisioned-pro",
      type: "chat",
      access: "provisioned",
      endpoints: ["/v2/chat/completions"],
    },
  ],
};

describe("GET /api/models isolate TTL cache and no-store HTTP headers", () => {
  beforeEach(() => {
    clearModelsCatalogCache();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  });

  afterEach(() => {
    clearModelsCatalogCache();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("caches upstream catalog for 300s, reuses across includeProvisioned toggles, and keeps Cache-Control: no-store", async () => {
    const db = createModelsMockDb();
    const env = {
      APP_ORIGIN: "https://prismoar.example.com",
      ENVIRONMENT: "production",
      SARVAM_API_KEY: "hosted-key-models-1",
      DB: db,
    };

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify(SAMPLE_UPSTREAM_MODELS), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const res1 = await worker.fetch(
      new Request("https://prismoar.example.com/api/models", {
        headers: { Cookie: "__Host-session=session_token_models_0123456789abcdef" },
      }),
      env,
    );
    expect(res1.status).toBe(200);
    expect(res1.headers.get("Cache-Control")).toBe("no-store");
    const body1 = (await res1.json()) as ApiEnvelope<{
      source: string;
      models: ReadonlyArray<{ id: string }>;
    }>;
    expect(body1.data?.source).toBe("hosted");
    expect(body1.data?.models.map((m) => m.id)).toEqual(["sarvam-105b"]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Repeat with includeProvisioned=true on hosted credentials reuses the cached catalog
    // while keeping hosted provisioned gating intact.
    const res2 = await worker.fetch(
      new Request("https://prismoar.example.com/api/models?includeProvisioned=true", {
        headers: { Cookie: "__Host-session=session_token_models_0123456789abcdef" },
      }),
      env,
    );
    expect(res2.status).toBe(200);
    expect(res2.headers.get("Cache-Control")).toBe("no-store");
    const body2 = (await res2.json()) as ApiEnvelope<{
      source: string;
      models: ReadonlyArray<{ id: string }>;
    }>;
    expect(body2.data?.source).toBe("hosted");
    expect(body2.data?.models.map((m) => m.id)).toEqual(["sarvam-105b"]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Different session BYOK key is isolated from hosted cache entry and reflects new source immediately.
    const res3 = await worker.fetch(
      new Request("https://prismoar.example.com/api/models", {
        headers: {
          Cookie: "__Host-session=session_token_models_0123456789abcdef",
          "X-Sarvam-Key": "byok-key-distinct-1",
        },
      }),
      env,
    );
    expect(res3.status).toBe(200);
    expect(res3.headers.get("Cache-Control")).toBe("no-store");
    const body3 = (await res3.json()) as ApiEnvelope<{
      source: string;
      models: ReadonlyArray<{ id: string }>;
    }>;
    expect(body3.data?.source).toBe("byok_session");
    expect(body3.data?.models.map((m) => m.id)).toEqual(["sarvam-105b"]);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // Toggling includeProvisioned=true on BYOK reuses the cached raw catalog without another upstream fetch.
    const res3Provisioned = await worker.fetch(
      new Request("https://prismoar.example.com/api/models?includeProvisioned=true", {
        headers: {
          Cookie: "__Host-session=session_token_models_0123456789abcdef",
          "X-Sarvam-Key": "byok-key-distinct-1",
        },
      }),
      env,
    );
    expect(res3Provisioned.status).toBe(200);
    expect(res3Provisioned.headers.get("Cache-Control")).toBe("no-store");
    const body3Provisioned = (await res3Provisioned.json()) as ApiEnvelope<{
      source: string;
      models: ReadonlyArray<{ id: string }>;
    }>;
    expect(body3Provisioned.data?.source).toBe("byok_session");
    expect(body3Provisioned.data?.models.map((m) => m.id)).toEqual([
      "sarvam-105b",
      "sarvam-provisioned-pro",
    ]);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // Advance past 300s TTL -> refreshes upstream.
    vi.advanceTimersByTime(300_001);
    const res4 = await worker.fetch(
      new Request("https://prismoar.example.com/api/models", {
        headers: { Cookie: "__Host-session=session_token_models_0123456789abcdef" },
      }),
      env,
    );
    expect(res4.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it("evicts oldest entry at the 64-entry cap", async () => {
    const db = createModelsMockDb();
    const env = {
      APP_ORIGIN: "https://prismoar.example.com",
      ENVIRONMENT: "production",
      DB: db,
    };

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify(SAMPLE_UPSTREAM_MODELS), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    for (let i = 0; i < 65; i += 1) {
      const res = await worker.fetch(
        new Request("https://prismoar.example.com/api/models", {
          headers: {
            Cookie: "__Host-session=session_token_models_0123456789abcdef",
            "X-Sarvam-Key": `byok-key-slot-${i}`,
          },
        }),
        env,
      );
      expect(res.status).toBe(200);
    }
    expect(fetchSpy).toHaveBeenCalledTimes(65);

    // Slot 1 is still cached (no new fetch).
    await worker.fetch(
      new Request("https://prismoar.example.com/api/models", {
        headers: {
          Cookie: "__Host-session=session_token_models_0123456789abcdef",
          "X-Sarvam-Key": "byok-key-slot-1",
        },
      }),
      env,
    );
    expect(fetchSpy).toHaveBeenCalledTimes(65);

    // Slot 0 was evicted when slot 64 was inserted -> triggers fresh fetch.
    await worker.fetch(
      new Request("https://prismoar.example.com/api/models", {
        headers: {
          Cookie: "__Host-session=session_token_models_0123456789abcdef",
          "X-Sarvam-Key": "byok-key-slot-0",
        },
      }),
      env,
    );
    expect(fetchSpy).toHaveBeenCalledTimes(66);
  });

  it("never caches failed upstream fetches and keeps Cache-Control: no-store on errors", async () => {
    const db = createModelsMockDb();
    const env = {
      APP_ORIGIN: "https://prismoar.example.com",
      ENVIRONMENT: "production",
      SARVAM_API_KEY: "hosted-key-err",
      DB: db,
    };

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("bad gateway", { status: 502 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify(SAMPLE_UPSTREAM_MODELS), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

    const errRes = await worker.fetch(
      new Request("https://prismoar.example.com/api/models", {
        headers: { Cookie: "__Host-session=session_token_models_0123456789abcdef" },
      }),
      env,
    );
    expect(errRes.status).toBe(502);
    expect(errRes.headers.get("Cache-Control")).toBe("no-store");

    const okRes = await worker.fetch(
      new Request("https://prismoar.example.com/api/models", {
        headers: { Cookie: "__Host-session=session_token_models_0123456789abcdef" },
      }),
      env,
    );
    expect(okRes.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    const unconfiguredRes = await worker.fetch(
      new Request("https://prismoar.example.com/api/models", {
        headers: { Cookie: "__Host-session=session_token_models_0123456789abcdef" },
      }),
      {
        APP_ORIGIN: "https://prismoar.example.com",
        ENVIRONMENT: "production",
        DB: db,
      },
    );
    expect(unconfiguredRes.status).toBe(503);
    expect(unconfiguredRes.headers.get("Cache-Control")).toBe("no-store");
  });

  it("trims whitespace-padded X-Sarvam-Key and hits the same modelsCatalogCache entry as the clean key", async () => {
    const db = createModelsMockDb();
    const env = {
      APP_ORIGIN: "https://prismoar.example.com",
      ENVIRONMENT: "production",
      SARVAM_API_KEY: "hosted-key-padded",
      DB: db,
    };

    const capturedAuthHeaders: Array<string | null> = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const headers = new Headers(init?.headers);
      capturedAuthHeaders.push(headers.get("Authorization"));
      return new Response(JSON.stringify(SAMPLE_UPSTREAM_MODELS), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const now = Date.now();
    const padded = await resolveAiCredentialsWithAllowlist(
      db,
      env,
      "usr_models_1",
      "  byok-session-key  ",
      now,
    );
    expect(padded.creds?.source).toBe("byok_session");
    expect(padded.creds?.apiKey).toBe("byok-session-key");

    const clean = await resolveAiCredentialsWithAllowlist(
      db,
      env,
      "usr_models_1",
      "byok-session-key",
      now,
    );
    expect(clean.creds?.source).toBe("byok_session");
    expect(clean.creds?.apiKey).toBe("byok-session-key");

    expect(padded.creds).not.toBeNull();
    expect(clean.creds).not.toBeNull();
    if (padded.creds !== null && clean.creds !== null) {
      await fetchModelsCached(padded.creds, now);
      await fetchModelsCached(clean.creds, now);
    }
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(capturedAuthHeaders).toEqual(["Bearer byok-session-key"]);

    // Subsequent HTTP request with padded header reuses the same cached catalog entry.
    const res = await worker.fetch(
      new Request("https://prismoar.example.com/api/models", {
        headers: {
          Cookie: "__Host-session=session_token_models_0123456789abcdef",
          "X-Sarvam-Key": "  byok-session-key  ",
        },
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("shares the hosted modelsCatalogCache entry when X-Sarvam-Key is whitespace-only", async () => {
    const db = createModelsMockDb();
    const env = {
      APP_ORIGIN: "https://prismoar.example.com",
      ENVIRONMENT: "production",
      SARVAM_API_KEY: "hosted-key-blank-header",
      DB: db,
    };

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify(SAMPLE_UPSTREAM_MODELS), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const resHosted = await worker.fetch(
      new Request("https://prismoar.example.com/api/models", {
        headers: { Cookie: "__Host-session=session_token_models_0123456789abcdef" },
      }),
      env,
    );
    expect(resHosted.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const resolvedBlank = await resolveAiCredentialsWithAllowlist(
      db,
      env,
      "usr_models_1",
      "   ",
      Date.now(),
    );
    expect(resolvedBlank.creds?.source).toBe("hosted");
    if (resolvedBlank.creds !== null) {
      await fetchModelsCached(resolvedBlank.creds, Date.now());
    }
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
