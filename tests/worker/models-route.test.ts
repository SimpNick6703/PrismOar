import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiEnvelope } from "../../src/shared/api-envelope.js";
import type { AppEnv } from "../../src/worker/env.js";
import worker from "../../src/worker/index.js";

function createMockDb(): D1Database {
  const prepare = (sql: string) => ({
    bind: () => ({
      first: async <T>(): Promise<T | null> => {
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
      all: async <T>() => ({ results: [] as T[] }),
      run: async () => ({ success: true }),
    }),
  });
  return { prepare } as unknown as D1Database;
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

describe("GET /api/models credential and provisioned gating", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("ignores includeProvisioned=true when using hosted credentials", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify(UPSTREAM_MODELS_PAYLOAD), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const env: AppEnv = {
      DB: createMockDb(),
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
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify(UPSTREAM_MODELS_PAYLOAD), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const env: AppEnv = {
      DB: createMockDb(),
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
  });
});
