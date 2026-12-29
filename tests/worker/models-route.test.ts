import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiEnvelope } from "../../src/shared/api-envelope.js";
import { encryptWithAad } from "../../src/worker/crypto.js";
import type { AppEnv } from "../../src/worker/env.js";
import worker from "../../src/worker/index.js";
import { resolveAiCredentialsWithAllowlist } from "../../src/worker/routes/workspace/ai-credentials.js";
import {
  clearHostedModelsCache,
  clearModelsCatalogCache,
  getCachedHostedModelIds,
} from "../../src/worker/routes/workspace/models-cache.js";

const TEST_ENCRYPTION_KEY_A = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=";
const TEST_ENCRYPTION_KEY_B = "ICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICA=";

interface MockSavedByokRow {
  readonly ciphertext: string;
  readonly iv: string;
  readonly preferred_model: string | null;
}

interface MockDbOptions {
  readonly savedByokRow?: MockSavedByokRow | null;
  readonly hostedAllowedModels?: readonly string[] | null;
}

interface MockBoundStatement {
  readonly __sql: string;
  readonly __bindings: readonly unknown[];
  readonly first: <T>() => Promise<T | null>;
  readonly all: <T>() => Promise<{ results: T[] }>;
  readonly run: () => Promise<{ success: boolean }>;
}

interface TrackedMockDb {
  readonly db: D1Database;
  readonly events: string[];
  readonly batchCalls: string[][];
  readonly getRoundTripCount: () => number;
}

function createMockDb(options: MockDbOptions = {}): TrackedMockDb {
  const events: string[] = [];
  const batchCalls: string[][] = [];
  let roundTrips = 0;

  const makeStatement = (sql: string, bindings: readonly unknown[]): MockBoundStatement => ({
    __sql: sql,
    __bindings: bindings,
    first: async <T>(): Promise<T | null> => {
      roundTrips += 1;
      events.push(`first:${sql}`);
      if (sql.includes("FROM sessions")) {
        return {
          token_hash: "mock-token-hash",
          user_id: "usr_1",
          csrf_hash: "mock-csrf-hash",
          preview_role: null,
          expires_at: Date.now() + 60_000,
          display_name: "Test User",
          avatar_url: null,
        } as T;
      }
      return null;
    },
    all: async <T>() => {
      roundTrips += 1;
      events.push(`all:${sql}`);
      return { results: [] as T[] };
    },
    run: async () => {
      roundTrips += 1;
      events.push(`run:${sql}`);
      return { success: true };
    },
  });

  const prepare = (sql: string) => ({
    bind: (...bindings: unknown[]) => makeStatement(sql, bindings),
  });

  const batch = async (stmts: readonly MockBoundStatement[]) => {
    roundTrips += 1;
    events.push("batch");
    batchCalls.push(stmts.map((stmt) => stmt.__sql));
    return stmts.map((stmt) => {
      if (stmt.__sql.includes("FROM byok_credentials")) {
        return {
          results: options.savedByokRow ? [options.savedByokRow] : [],
          success: true,
        };
      }
      if (stmt.__sql.includes("FROM app_settings")) {
        const results =
          options.hostedAllowedModels !== undefined && options.hostedAllowedModels !== null
            ? [
                {
                  key: "ai.hosted_allowed_models",
                  value_json: JSON.stringify(options.hostedAllowedModels),
                },
              ]
            : [];
        return { results, success: true };
      }
      return { results: [], success: true };
    });
  };

  return {
    db: { prepare, batch } as unknown as D1Database,
    events,
    batchCalls,
    getRoundTripCount: () => roundTrips,
  };
}

const UPSTREAM_MODELS_PAYLOAD = {
  data: [
    {
      id: "prismoar-chat-v1",
      type: "chat",
      access: "standard",
      whitelisted: true,
      endpoints: ["/chat/completions"],
    },
    {
      id: "restricted-serverless",
      type: "chat",
      access: "standard",
      whitelisted: false,
      endpoints: ["/chat/completions"],
    },
    {
      id: "provisioned-chat",
      type: "chat",
      access: "provisioned",
      whitelisted: false,
      endpoints: ["/chat/completions"],
    },
    {
      id: "dall-e-3",
      endpoints: [],
    },
  ],
};

const MULTI_MODEL_UPSTREAM_PAYLOAD = {
  data: [
    ...UPSTREAM_MODELS_PAYLOAD.data.slice(0, 1),
    {
      id: "prismoar-chat-v2",
      type: "chat",
      access: "standard",
      whitelisted: true,
      endpoints: ["/chat/completions"],
    },
    ...UPSTREAM_MODELS_PAYLOAD.data.slice(1),
  ],
};

describe("GET /api/models credential and provisioned gating", () => {
  beforeEach(() => {
    clearModelsCatalogCache();
    clearHostedModelsCache();
  });

  afterEach(() => {
    clearModelsCatalogCache();
    clearHostedModelsCache();
    vi.unstubAllGlobals();
  });

  it("ignores includeProvisioned=true when using hosted credentials", async () => {
    const mockDb = createMockDb();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify(UPSTREAM_MODELS_PAYLOAD), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const env: AppEnv = {
      DB: mockDb.db,
      HOSTED_AI_BASE_URL: "https://api.example.com/v2",
      SARVAM_API_KEY: "hosted-key",
    };

    const res = await worker.fetch(
      new Request("https://prismoar.example.com/api/models?includeProvisioned=true", {
        headers: { Cookie: "__Host-session=valid-session-token-1234567890" },
      }),
      env,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as ApiEnvelope<{
      readonly source: string;
      readonly models: readonly { readonly id: string }[];
    }>;
    expect(body.success).toBe(true);
    expect(body.data?.source).toBe("hosted");
    expect(body.data?.models.map((m) => m.id)).toEqual(["prismoar-chat-v1"]);
  });

  it("includes eligible provisioned models for BYOK keys while still blocking unwhitelisted serverless models", async () => {
    const mockDb = createMockDb();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify(UPSTREAM_MODELS_PAYLOAD), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const env: AppEnv = {
      DB: mockDb.db,
      HOSTED_AI_BASE_URL: "https://api.example.com/v2",
      SARVAM_API_KEY: "hosted-key",
    };

    const res = await worker.fetch(
      new Request("https://prismoar.example.com/api/models?includeProvisioned=true", {
        headers: {
          Cookie: "__Host-session=valid-session-token-1234567890",
          "X-Sarvam-Key": "byok-session-key",
        },
      }),
      env,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as ApiEnvelope<{
      readonly source: string;
      readonly models: readonly { readonly id: string }[];
    }>;
    expect(body.success).toBe(true);
    expect(body.data?.source).toBe("byok_session");
    expect(body.data?.models.map((m) => m.id)).toEqual(["prismoar-chat-v1", "provisioned-chat"]);
    expect(mockDb.batchCalls).toHaveLength(0);
    expect(mockDb.getRoundTripCount()).toBe(1);
  });

  it("batches BYOK and hosted allowlist lookups in at most 2 D1 round-trips with 0 post-upstream D1 calls", async () => {
    const mockDb = createMockDb({ hostedAllowedModels: ["prismoar-chat-v2"] });
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      mockDb.events.push("upstream_fetch");
      return new Response(JSON.stringify(MULTI_MODEL_UPSTREAM_PAYLOAD), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const env: AppEnv = {
      DB: mockDb.db,
      HOSTED_AI_BASE_URL: "https://api.example.com/v2",
      SARVAM_API_KEY: "hosted-key",
      CREDENTIAL_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_A,
    };

    const res = await worker.fetch(
      new Request("https://prismoar.example.com/api/models", {
        headers: { Cookie: "__Host-session=valid-session-token-1234567890" },
      }),
      env,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = (await res.json()) as ApiEnvelope<{
      readonly source: string;
      readonly models: readonly { readonly id: string }[];
    }>;
    expect(body.success).toBe(true);
    expect(body.data?.source).toBe("hosted");
    expect(body.data?.models.map((m) => m.id)).toEqual(["prismoar-chat-v2"]);

    // Hosted cache still records unfiltered chat model IDs before allowlist filtering.
    const cachedHostedIds = getCachedHostedModelIds("https://api.example.com/v2", Date.now());
    expect(cachedHostedIds).not.toBeNull();
    expect(Array.from(cachedHostedIds ?? [])).toEqual(["prismoar-chat-v1", "prismoar-chat-v2"]);

    // At most 2 D1 round-trips total (session + 1 batch) and 0 post-upstream D1 calls.
    expect(mockDb.getRoundTripCount()).toBe(2);
    expect(mockDb.batchCalls).toHaveLength(1);
    expect(mockDb.batchCalls[0]).toHaveLength(2);
    expect(mockDb.batchCalls[0]?.[0]).toContain("FROM byok_credentials");
    expect(mockDb.batchCalls[0]?.[0]).toContain("LIMIT 1");
    expect(mockDb.batchCalls[0]?.[1]).toContain("FROM app_settings");
    expect(mockDb.batchCalls[0]?.[1]).toContain("LIMIT 1");

    const fetchIndex = mockDb.events.indexOf("upstream_fetch");
    expect(fetchIndex).toBeGreaterThan(0);
    expect(mockDb.events.slice(fetchIndex + 1)).toEqual([]);
  });

  it("batches only app_settings when CREDENTIAL_ENCRYPTION_KEY is absent", async () => {
    const mockDb = createMockDb({ hostedAllowedModels: ["prismoar-chat-v1"] });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify(MULTI_MODEL_UPSTREAM_PAYLOAD), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const env: AppEnv = {
      DB: mockDb.db,
      HOSTED_AI_BASE_URL: "https://api.example.com/v2",
      SARVAM_API_KEY: "hosted-key",
    };

    const res = await worker.fetch(
      new Request("https://prismoar.example.com/api/models", {
        headers: { Cookie: "__Host-session=valid-session-token-1234567890" },
      }),
      env,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as ApiEnvelope<{
      readonly source: string;
      readonly models: readonly { readonly id: string }[];
    }>;
    expect(body.data?.source).toBe("hosted");
    expect(body.data?.models.map((m) => m.id)).toEqual(["prismoar-chat-v1"]);
    expect(mockDb.getRoundTripCount()).toBe(2);
    expect(mockDb.batchCalls).toHaveLength(1);
    expect(mockDb.batchCalls[0]).toHaveLength(1);
    expect(mockDb.batchCalls[0]?.[0]).toContain("FROM app_settings");
  });

  it("falls back to hosted credentials with the batched allowlist when saved BYOK decryption fails", async () => {
    const rotatedPayload = await encryptWithAad("stale-byok-key", TEST_ENCRYPTION_KEY_B, "usr_1");
    const mockDb = createMockDb({
      savedByokRow: {
        ciphertext: rotatedPayload.ciphertext,
        iv: rotatedPayload.iv,
        preferred_model: "prismoar-chat-v1",
      },
      hostedAllowedModels: ["prismoar-chat-v1"],
    });
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      mockDb.events.push("upstream_fetch");
      return new Response(JSON.stringify(MULTI_MODEL_UPSTREAM_PAYLOAD), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const env: AppEnv = {
      DB: mockDb.db,
      HOSTED_AI_BASE_URL: "https://api.example.com/v2",
      SARVAM_API_KEY: "hosted-key",
      CREDENTIAL_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_A,
    };

    const res = await worker.fetch(
      new Request("https://prismoar.example.com/api/models", {
        headers: { Cookie: "__Host-session=valid-session-token-1234567890" },
      }),
      env,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as ApiEnvelope<{
      readonly source: string;
      readonly models: readonly { readonly id: string }[];
    }>;
    expect(body.data?.source).toBe("hosted");
    expect(body.data?.models.map((m) => m.id)).toEqual(["prismoar-chat-v1"]);
    expect(mockDb.getRoundTripCount()).toBe(2);
    expect(mockDb.batchCalls).toHaveLength(1);
    const fetchIndex = mockDb.events.indexOf("upstream_fetch");
    expect(mockDb.events.slice(fetchIndex + 1)).toEqual([]);
  });

  it("uses saved BYOK credentials without applying hosted allowlist filtering", async () => {
    const encrypted = await encryptWithAad("saved-byok-key", TEST_ENCRYPTION_KEY_A, "usr_1");
    const mockDb = createMockDb({
      savedByokRow: {
        ciphertext: encrypted.ciphertext,
        iv: encrypted.iv,
        preferred_model: "prismoar-chat-v1",
      },
      hostedAllowedModels: ["prismoar-chat-v1"],
    });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify(MULTI_MODEL_UPSTREAM_PAYLOAD), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const env: AppEnv = {
      DB: mockDb.db,
      HOSTED_AI_BASE_URL: "https://api.example.com/v2",
      SARVAM_API_KEY: "hosted-key",
      CREDENTIAL_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_A,
    };

    const res = await worker.fetch(
      new Request("https://prismoar.example.com/api/models?includeProvisioned=true", {
        headers: { Cookie: "__Host-session=valid-session-token-1234567890" },
      }),
      env,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as ApiEnvelope<{
      readonly source: string;
      readonly models: readonly { readonly id: string }[];
    }>;
    expect(body.data?.source).toBe("byok_saved");
    expect(body.data?.models.map((m) => m.id)).toEqual([
      "prismoar-chat-v1",
      "prismoar-chat-v2",
      "provisioned-chat",
    ]);
    expect(mockDb.getRoundTripCount()).toBe(2);
    expect(mockDb.batchCalls).toHaveLength(1);
  });

  it("skips db.batch() when neither CREDENTIAL_ENCRYPTION_KEY nor SARVAM_API_KEY is configured", async () => {
    const mockDb = createMockDb();
    const env: AppEnv = {
      DB: mockDb.db,
      HOSTED_AI_BASE_URL: "https://api.example.com/v2",
    };

    const res = await worker.fetch(
      new Request("https://prismoar.example.com/api/models", {
        headers: { Cookie: "__Host-session=valid-session-token-1234567890" },
      }),
      env,
    );

    expect(res.status).toBe(503);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(mockDb.batchCalls).toHaveLength(0);
    expect(mockDb.getRoundTripCount()).toBe(1);
  });

  it("treats whitespace-only X-Sarvam-Key as absent and falls back to saved BYOK", async () => {
    const encrypted = await encryptWithAad("saved-byok-key", TEST_ENCRYPTION_KEY_A, "usr_1");
    const mockDb = createMockDb({
      savedByokRow: {
        ciphertext: encrypted.ciphertext,
        iv: encrypted.iv,
        preferred_model: "prismoar-chat-v1",
      },
      hostedAllowedModels: ["prismoar-chat-v1"],
    });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify(MULTI_MODEL_UPSTREAM_PAYLOAD), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const env: AppEnv = {
      DB: mockDb.db,
      HOSTED_AI_BASE_URL: "https://api.example.com/v2",
      SARVAM_API_KEY: "hosted-key",
      CREDENTIAL_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_A,
    };

    const resolved = await resolveAiCredentialsWithAllowlist(
      mockDb.db,
      env,
      "usr_1",
      "   \t  ",
      Date.now(),
    );
    expect(resolved.creds?.source).toBe("byok_saved");
    expect(resolved.creds?.apiKey).toBe("saved-byok-key");
    expect(resolved.hostedAllowedModels).toBeNull();

    const routeDb = createMockDb({
      savedByokRow: {
        ciphertext: encrypted.ciphertext,
        iv: encrypted.iv,
        preferred_model: "prismoar-chat-v1",
      },
      hostedAllowedModels: ["prismoar-chat-v1"],
    });
    const res = await worker.fetch(
      new Request("https://prismoar.example.com/api/models?includeProvisioned=true", {
        headers: {
          Cookie: "__Host-session=valid-session-token-1234567890",
          "X-Sarvam-Key": "   ",
        },
      }),
      { ...env, DB: routeDb.db },
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as ApiEnvelope<{
      readonly source: string;
      readonly models: readonly { readonly id: string }[];
    }>;
    expect(body.data?.source).toBe("byok_saved");
    expect(body.data?.models.map((m) => m.id)).toEqual([
      "prismoar-chat-v1",
      "prismoar-chat-v2",
      "provisioned-chat",
    ]);
    expect(routeDb.getRoundTripCount()).toBe(2);
    expect(routeDb.batchCalls).toHaveLength(1);
  });

  it("treats whitespace-only X-Sarvam-Key as absent and falls back to hosted credentials with allowlist", async () => {
    const mockDb = createMockDb({ hostedAllowedModels: ["prismoar-chat-v2"] });
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      mockDb.events.push("upstream_fetch");
      return new Response(JSON.stringify(MULTI_MODEL_UPSTREAM_PAYLOAD), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const env: AppEnv = {
      DB: mockDb.db,
      HOSTED_AI_BASE_URL: "https://api.example.com/v2",
      SARVAM_API_KEY: "hosted-key",
      CREDENTIAL_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_A,
    };

    const resolved = await resolveAiCredentialsWithAllowlist(
      mockDb.db,
      env,
      "usr_1",
      "   ",
      Date.now(),
    );
    expect(resolved.creds?.source).toBe("hosted");
    expect(resolved.creds?.apiKey).toBe("hosted-key");
    expect(resolved.hostedAllowedModels).toEqual(["prismoar-chat-v2"]);

    const routeDb = createMockDb({ hostedAllowedModels: ["prismoar-chat-v2"] });
    const routeFetch = vi.fn<typeof fetch>().mockImplementation(async () => {
      routeDb.events.push("upstream_fetch");
      return new Response(JSON.stringify(MULTI_MODEL_UPSTREAM_PAYLOAD), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", routeFetch);

    const res = await worker.fetch(
      new Request("https://prismoar.example.com/api/models", {
        headers: {
          Cookie: "__Host-session=valid-session-token-1234567890",
          "X-Sarvam-Key": "   ",
        },
      }),
      { ...env, DB: routeDb.db },
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as ApiEnvelope<{
      readonly source: string;
      readonly models: readonly { readonly id: string }[];
    }>;
    expect(body.data?.source).toBe("hosted");
    expect(body.data?.models.map((m) => m.id)).toEqual(["prismoar-chat-v2"]);
    expect(routeDb.getRoundTripCount()).toBe(2);
    expect(routeDb.batchCalls).toHaveLength(1);
    const fetchIndex = routeDb.events.indexOf("upstream_fetch");
    expect(fetchIndex).toBeGreaterThan(0);
    expect(routeDb.events.slice(fetchIndex + 1)).toEqual([]);
  });

  it("trims leading and trailing spaces from X-Sarvam-Key before upstream authentication", async () => {
    const mockDb = createMockDb();
    let capturedAuthHeader: string | null = null;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_input, init) => {
      const headers = new Headers(init?.headers);
      capturedAuthHeader = headers.get("Authorization");
      return new Response(JSON.stringify(UPSTREAM_MODELS_PAYLOAD), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const env: AppEnv = {
      DB: mockDb.db,
      HOSTED_AI_BASE_URL: "https://api.example.com/v2",
      SARVAM_API_KEY: "hosted-key",
    };

    const resolved = await resolveAiCredentialsWithAllowlist(
      mockDb.db,
      env,
      "usr_1",
      "  byok-session-key  ",
      Date.now(),
    );
    expect(resolved.creds?.source).toBe("byok_session");
    expect(resolved.creds?.apiKey).toBe("byok-session-key");
    expect(resolved.hostedAllowedModels).toBeNull();
    expect(mockDb.batchCalls).toHaveLength(0);

    const res = await worker.fetch(
      new Request("https://prismoar.example.com/api/models", {
        headers: {
          Cookie: "__Host-session=valid-session-token-1234567890",
          "X-Sarvam-Key": "  byok-session-key  ",
        },
      }),
      env,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as ApiEnvelope<{
      readonly source: string;
      readonly models: readonly { readonly id: string }[];
    }>;
    expect(body.data?.source).toBe("byok_session");
    expect(capturedAuthHeader).toBe("Bearer byok-session-key");
    expect(mockDb.batchCalls).toHaveLength(0);
    expect(mockDb.getRoundTripCount()).toBe(1);
  });
});
