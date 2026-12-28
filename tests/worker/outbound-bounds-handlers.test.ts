import { describe, expect, it, vi } from "vitest";
import { exchangeOAuthCode } from "../../src/worker/auth/oauth.js";
import { discordAuthProvider } from "../../src/worker/providers/auth/discord.js";
import type { OAuthProviderConfig } from "../../src/worker/providers/auth/provider.js";
import {
  moderateInput,
  type ModerationConfig,
} from "../../src/worker/providers/moderation/openai-moderation.js";

const OVERSIZED_BYTES = 64 * 1024 + 1;

function createTrackedHeaderOverflowResponse(): {
  readonly response: Response;
  readonly isCanceled: () => boolean;
} {
  let canceled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"ok":true}'));
      controller.close();
    },
    cancel() {
      canceled = true;
    },
  });
  return {
    response: new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(OVERSIZED_BYTES),
      },
    }),
    isCanceled: () => canceled,
  };
}

function createTrackedChunkedOverflowResponse(): {
  readonly response: Response;
  readonly isCanceled: () => boolean;
  readonly getChunksPulled: () => number;
} {
  let canceled = false;
  let chunksPulled = 0;
  const chunk = new Uint8Array(16 * 1024).fill(0x78);
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunksPulled += 1;
      if (chunksPulled > 10) {
        controller.close();
        return;
      }
      controller.enqueue(chunk);
    },
    cancel() {
      canceled = true;
    },
  });
  return {
    response: new Response(stream, {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
    isCanceled: () => canceled,
    getChunksPulled: () => chunksPulled,
  };
}

const DISCORD_TEST_CONFIG: OAuthProviderConfig = {
  id: "discord",
  displayName: "Discord",
  enabled: true,
  authorizeUrl: "https://discord.com/oauth2/authorize",
  tokenUrl: "https://discord.com/api/oauth2/token",
  userInfoUrl: "https://discord.com/api/users/@me",
  scopes: ["identify"],
  clientId: "client-id",
  clientSecret: "client-secret",
  redirectUri: "https://prismoar.example.com/auth/discord/callback",
  usePkce: true,
};

describe("Outbound bounded JSON readers for moderation and OAuth", () => {
  it("cancels oversized Content-Length and chunked streams in moderateInput (fail-closed)", async () => {
    const closedCfg: ModerationConfig = {
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: "omni-moderation-latest",
      failMode: "closed",
    };

    const headerOverflow = createTrackedHeaderOverflowResponse();
    const headerFetch = vi.fn<typeof fetch>(async () => headerOverflow.response);
    const headerResult = await moderateInput(closedCfg, "hello", headerFetch);
    expect(headerResult).toEqual({
      allowed: false,
      statusCode: 503,
      responseCode: "MODERATION_UNAVAILABLE",
      flaggedCategories: [],
      degraded: true,
    });
    expect(headerOverflow.isCanceled()).toBe(true);

    const chunkedOverflow = createTrackedChunkedOverflowResponse();
    const chunkedFetch = vi.fn<typeof fetch>(async () => chunkedOverflow.response);
    const chunkedResult = await moderateInput(closedCfg, "hello", chunkedFetch);
    expect(chunkedResult).toEqual({
      allowed: false,
      statusCode: 503,
      responseCode: "MODERATION_UNAVAILABLE",
      flaggedCategories: [],
      degraded: true,
    });
    expect(chunkedOverflow.isCanceled()).toBe(true);
    expect(chunkedOverflow.getChunksPulled()).toBeLessThan(10);
  });

  it("cancels oversized Content-Length and chunked streams in moderateInput (fail-open)", async () => {
    const openCfg: ModerationConfig = {
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: "omni-moderation-latest",
      failMode: "open",
    };

    const headerOverflow = createTrackedHeaderOverflowResponse();
    const headerFetch = vi.fn<typeof fetch>(async () => headerOverflow.response);
    const headerResult = await moderateInput(openCfg, "hello", headerFetch);
    expect(headerResult).toEqual({
      allowed: true,
      statusCode: 200,
      responseCode: "OK",
      flaggedCategories: [],
      degraded: true,
    });
    expect(headerOverflow.isCanceled()).toBe(true);

    const chunkedOverflow = createTrackedChunkedOverflowResponse();
    const chunkedFetch = vi.fn<typeof fetch>(async () => chunkedOverflow.response);
    const chunkedResult = await moderateInput(openCfg, "hello", chunkedFetch);
    expect(chunkedResult).toEqual({
      allowed: true,
      statusCode: 200,
      responseCode: "OK",
      flaggedCategories: [],
      degraded: true,
    });
    expect(chunkedOverflow.isCanceled()).toBe(true);
    expect(chunkedOverflow.getChunksPulled()).toBeLessThan(10);
  });

  it("cancels oversized Content-Length and chunked streams on OAuth token exchange", async () => {
    const headerOverflow = createTrackedHeaderOverflowResponse();
    const headerFetch = vi.fn<typeof fetch>(async () => headerOverflow.response);
    await expect(
      exchangeOAuthCode(discordAuthProvider, DISCORD_TEST_CONFIG, "code-1", "verifier-1", headerFetch),
    ).rejects.toThrow(/exceeds/i);
    expect(headerOverflow.isCanceled()).toBe(true);

    const chunkedOverflow = createTrackedChunkedOverflowResponse();
    const chunkedFetch = vi.fn<typeof fetch>(async () => chunkedOverflow.response);
    await expect(
      exchangeOAuthCode(discordAuthProvider, DISCORD_TEST_CONFIG, "code-1", "verifier-1", chunkedFetch),
    ).rejects.toThrow(/exceeds/i);
    expect(chunkedOverflow.isCanceled()).toBe(true);
    expect(chunkedOverflow.getChunksPulled()).toBeLessThan(10);
  });

  it("cancels oversized Content-Length and chunked streams on OAuth profile fetch", async () => {
    const headerOverflow = createTrackedHeaderOverflowResponse();
    const headerFetch = vi.fn<typeof fetch>(async (url) => {
      if (String(url).includes("/oauth2/token")) {
        return new Response(JSON.stringify({ access_token: "tok-1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return headerOverflow.response;
    });
    await expect(
      exchangeOAuthCode(discordAuthProvider, DISCORD_TEST_CONFIG, "code-1", "verifier-1", headerFetch),
    ).rejects.toThrow(/exceeds/i);
    expect(headerOverflow.isCanceled()).toBe(true);

    const chunkedOverflow = createTrackedChunkedOverflowResponse();
    const chunkedFetch = vi.fn<typeof fetch>(async (url) => {
      if (String(url).includes("/oauth2/token")) {
        return new Response(JSON.stringify({ access_token: "tok-1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return chunkedOverflow.response;
    });
    await expect(
      exchangeOAuthCode(discordAuthProvider, DISCORD_TEST_CONFIG, "code-1", "verifier-1", chunkedFetch),
    ).rejects.toThrow(/exceeds/i);
    expect(chunkedOverflow.isCanceled()).toBe(true);
    expect(chunkedOverflow.getChunksPulled()).toBeLessThan(10);
  });
});
