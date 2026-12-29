import { describe, expect, it, vi } from "vitest";
import { PostgresHttpSink } from "../../src/worker/archive/archive-sink.js";
import { exchangeOAuthCode } from "../../src/worker/auth.js";
import {
  buildOtlpTracePayload,
  exportToDestinations,
} from "../../src/worker/observability/otlp-exporter.js";
import {
  DEFAULT_USER_AGENT,
  cancelResponseBody,
  clampOutboundTimeoutMs,
  isReservedOutboundHeader,
  readBoundedResponseBytes,
  readBoundedResponseJson,
  safeFetch,
} from "../../src/worker/outbound-fetch.js";
import { synthesizeSpeech } from "../../src/worker/providers/ai/bulbul.js";
import {
  createChatCompletion,
  fetchModels,
  streamChatCompletion,
} from "../../src/worker/providers/ai/openai-compat.js";
import { routeDecision } from "../../src/worker/providers/ai/sarvam-prism.js";
import { githubAuthProvider } from "../../src/worker/providers/auth/github.js";
import type { OAuthProviderConfig } from "../../src/worker/providers/auth/provider.js";
import { moderateInput } from "../../src/worker/providers/moderation/openai-moderation.js";

interface TrackedStreamResponse {
  readonly response: Response;
  readonly isCanceled: () => boolean;
}

function createTrackedResponse(
  bodyText: string,
  init: ResponseInit = {},
): TrackedStreamResponse {
  let canceled = false;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(bodyText));
      controller.close();
    },
    cancel() {
      canceled = true;
    },
  });
  return {
    response: new Response(stream, init),
    isCanceled: () => canceled,
  };
}

describe("safeFetch and outbound response body hygiene", () => {
  it("enforces SSRF checks, redirect: manual, clamped timeout, and non-overridable User-Agent", async () => {
    await expect(
      safeFetch("http://example.com/insecure", {}, () => "ok"),
    ).rejects.toThrow();
    await expect(
      safeFetch("https://127.0.0.1/internal", {}, () => "ok"),
    ).rejects.toThrow();

    expect(clampOutboundTimeoutMs(undefined, 5_000)).toBe(5_000);
    expect(clampOutboundTimeoutMs(-10, 5_000)).toBe(5_000);
    expect(clampOutboundTimeoutMs(Number.NaN, 5_000)).toBe(5_000);
    expect(clampOutboundTimeoutMs(999_999)).toBe(60_000);
    expect(clampOutboundTimeoutMs(250)).toBe(250);

    expect(isReservedOutboundHeader("User-Agent")).toBe(true);
    expect(isReservedOutboundHeader("  user-agent ")).toBe(true);
    expect(isReservedOutboundHeader("CONTENT-TYPE")).toBe(true);
    expect(isReservedOutboundHeader("Host")).toBe(true);
    expect(isReservedOutboundHeader("Authorization")).toBe(false);

    const tracked = createTrackedResponse("unused", { status: 200 });
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("User-Agent")).toBe(DEFAULT_USER_AGENT);
      expect(headers.get("Host")).toBeNull();
      expect(headers.get("X-Trace")).toBe("abc");
      expect(init?.redirect).toBe("manual");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return tracked.response;
    });

    const result = await safeFetch(
      "https://api.example.com/v1/test",
      {
        method: "POST",
        headers: {
          "user-agent": "Spoofed/9.9",
          host: "evil.example.com",
          "X-Trace": "abc",
        },
        body: "{}",
        timeoutMs: 2_000,
        fetchImpl: fetchMock,
      },
      (res) => res.status,
    );

    expect(result).toBe(200);
    expect(tracked.isCanceled()).toBe(true);
  });

  it("swallows cancellation errors in cancelResponseBody", async () => {
    const failingStream = new ReadableStream<Uint8Array>({
      cancel() {
        return Promise.reject(new Error("already closed"));
      },
    });
    const res = new Response(failingStream, { status: 200 });
    await expect(cancelResponseBody(res)).resolves.toBeUndefined();
  });

  it("cancels unread response bodies in exportToDestinations on both 2xx and non-2xx", async () => {
    const okTracked = createTrackedResponse("ok", { status: 200 });
    const errTracked = createTrackedResponse("err", { status: 502 });
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      return String(url).includes("ok.example.com")
        ? okTracked.response
        : errTracked.response;
    });

    const payload = buildOtlpTracePayload({
      traceId: "0123456789abcdef0123456789abcdef",
      spanId: "0123456789abcdef",
      name: "test.span",
      requestId: "req-1",
      startTimeUnixNano: "100",
      endTimeUnixNano: "200",
      attributes: {},
    });

    const results = await exportToDestinations(
      [
        { id: "ok", endpointUrl: "https://ok.example.com/v1/traces", authHeaderName: "Authorization" },
        { id: "err", endpointUrl: "https://err.example.com/v1/traces", authHeaderName: "Authorization" },
      ],
      payload,
      5,
      fetchMock,
    );

    expect(results[0]?.ok).toBe(true);
    expect(results[1]?.ok).toBe(false);
    expect(okTracked.isCanceled()).toBe(true);
    expect(errTracked.isCanceled()).toBe(true);
  });

  it("cancels unread response bodies in PostgresHttpSink.pushBatch on 2xx and non-2xx", async () => {
    const okTracked = createTrackedResponse("{}", { status: 200 });
    const errTracked = createTrackedResponse("fail", { status: 500 });
    const row = {
      seq: 1,
      tableName: "threads",
      rowPk: "t1",
      op: "UPSERT" as const,
      payloadJson: "{}",
      createdAt: 1,
    };

    const okSink = new PostgresHttpSink(
      { endpointUrl: "https://archive.example.com/wal", authToken: "wal-secret-token" },
      vi.fn<typeof fetch>().mockResolvedValue(okTracked.response),
    );
    const okRes = await okSink.pushBatch([row]);
    expect(okRes.ok).toBe(true);
    expect(okTracked.isCanceled()).toBe(true);

    const errSink = new PostgresHttpSink(
      { endpointUrl: "https://archive.example.com/wal", authToken: "wal-secret-token" },
      vi.fn<typeof fetch>().mockResolvedValue(errTracked.response),
    );
    const errRes = await errSink.pushBatch([row]);
    expect(errRes.ok).toBe(false);
    expect(errTracked.isCanceled()).toBe(true);
  });

  it("cancels unread error response bodies in exchangeOAuthCode", async () => {
    const cfg: OAuthProviderConfig = {
      id: "github",
      displayName: "GitHub",
      enabled: true,
      usePkce: true,
      clientId: "cid",
      clientSecret: "csec",
      redirectUri: "https://prismoar.example.com/auth/github/callback",
      authorizeUrl: "https://github.com/login/oauth/authorize",
      tokenUrl: "https://github.com/login/oauth/access_token",
      userInfoUrl: "https://api.github.com/user",
      scopes: ["read:user"],
    };

    const tokenErr = createTrackedResponse("bad code", { status: 400 });
    await expect(
      exchangeOAuthCode(
        githubAuthProvider,
        cfg,
        "code1",
        "verifier1",
        vi.fn<typeof fetch>().mockResolvedValueOnce(tokenErr.response),
      ),
    ).rejects.toThrow("OAuth token exchange failed (400).");
    expect(tokenErr.isCanceled()).toBe(true);

    const tokenOk = createTrackedResponse(JSON.stringify({ access_token: "tok" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
    const infoErr = createTrackedResponse("denied", { status: 401 });
    await expect(
      exchangeOAuthCode(
        githubAuthProvider,
        cfg,
        "code2",
        "verifier2",
        vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(tokenOk.response)
          .mockResolvedValueOnce(infoErr.response),
      ),
    ).rejects.toThrow("OAuth profile fetch failed (401).");
    expect(tokenOk.response.bodyUsed).toBe(true);
    expect(infoErr.isCanceled()).toBe(true);
  });

  it("cancels unread error bodies across OpenAI-compat, Bulbul, Sarvam Prism, and Moderation", async () => {
    const modelsErr = createTrackedResponse("down", { status: 503 });
    await expect(
      fetchModels(
        { baseUrl: "https://ai.example.com/v1", apiKey: "k" },
        vi.fn<typeof fetch>().mockResolvedValue(modelsErr.response),
      ),
    ).rejects.toThrow("Models request failed with status 503.");
    expect(modelsErr.isCanceled()).toBe(true);

    const chatErr = createTrackedResponse("rate limited", { status: 429 });
    await expect(
      createChatCompletion(
        { baseUrl: "https://ai.example.com/v1", apiKey: "k" },
        { model: "m1", messages: [{ role: "user", content: "hi" }] },
        vi.fn<typeof fetch>().mockResolvedValue(chatErr.response),
      ),
    ).rejects.toThrow("Chat completion failed with status 429.");
    expect(chatErr.isCanceled()).toBe(true);

    const ttsStatusErr = createTrackedResponse("tts err", { status: 500 });
    await expect(
      synthesizeSpeech(
        { baseUrl: "https://tts.example.com/v1", apiKey: "k" },
        { text: "hello" },
        vi.fn<typeof fetch>().mockResolvedValue(ttsStatusErr.response),
      ),
    ).rejects.toThrow("TTS request failed with status 500.");
    expect(ttsStatusErr.isCanceled()).toBe(true);

    const ttsMimeErr = createTrackedResponse("<html>nope</html>", {
      status: 200,
      headers: { "Content-Type": "text/html" },
    });
    await expect(
      synthesizeSpeech(
        { baseUrl: "https://tts.example.com/v1", apiKey: "k" },
        { text: "hello" },
        vi.fn<typeof fetch>().mockResolvedValue(ttsMimeErr.response),
      ),
    ).rejects.toThrow("Unsupported audio content type: text/html");
    expect(ttsMimeErr.isCanceled()).toBe(true);

    const prismErr = createTrackedResponse("prism err", { status: 502 });
    await expect(
      routeDecision(
        { baseUrl: "https://prism.example.com/v1", apiKey: "k" },
        { input: "help", candidates: ["a", "b"] },
        vi.fn<typeof fetch>().mockResolvedValue(prismErr.response),
      ),
    ).rejects.toThrow("Prism decision request failed with status 502.");
    expect(prismErr.isCanceled()).toBe(true);

    const modErr = createTrackedResponse("mod err", { status: 500 });
    const modRes = await moderateInput(
      {
        baseUrl: "https://mod.example.com/v1",
        apiKey: "k",
        model: "omni-moderation-latest",
        failMode: "closed",
      },
      "hello",
      vi.fn<typeof fetch>().mockResolvedValue(modErr.response),
    );
    expect(modRes.statusCode).toBe(503);
    expect(modRes.degraded).toBe(true);
    expect(modErr.isCanceled()).toBe(true);
  });

  it("reads bounded response bytes and JSON within limit and cancels streams on Content-Length or chunked overflow", async () => {
    const okBytesRes = new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    const bytes = await readBoundedResponseBytes(okBytesRes, 4);
    expect(Array.from(bytes)).toEqual([1, 2, 3, 4]);

    const okJsonRes = new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
    expect(await readBoundedResponseJson(okJsonRes, 64)).toEqual({ ok: true });

    // Oversized Content-Length cancels stream without reading body
    const headerOverflow = createTrackedResponse("small", {
      status: 200,
      headers: { "Content-Length": "1024" },
    });
    await expect(readBoundedResponseBytes(headerOverflow.response, 128)).rejects.toThrow(
      /exceeds/i,
    );
    expect(headerOverflow.isCanceled()).toBe(true);

    // Oversized chunked stream without Content-Length cancels stream early
    let chunkedCanceled = false;
    let chunksPulled = 0;
    const chunkedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        if (chunksPulled > 10) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(64).fill(65));
      },
      cancel() {
        chunkedCanceled = true;
      },
    });
    await expect(
      readBoundedResponseBytes(new Response(chunkedStream, { status: 200 }), 100),
    ).rejects.toThrow(/exceeds/i);
    expect(chunkedCanceled).toBe(true);
    expect(chunksPulled).toBeLessThan(10);

    // Oversized chunked JSON cancels stream early
    let jsonCanceled = false;
    let jsonChunks = 0;
    const oversizedJsonStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        jsonChunks += 1;
        if (jsonChunks === 1) {
          controller.enqueue(new TextEncoder().encode(`{"data":"${"x".repeat(40)}`));
        } else if (jsonChunks === 2) {
          controller.enqueue(new TextEncoder().encode(`${"x".repeat(40)}"}`));
        } else {
          controller.close();
        }
      },
      cancel() {
        jsonCanceled = true;
      },
    });
    await expect(
      readBoundedResponseJson(new Response(oversizedJsonStream, { status: 200 }), 64),
    ).rejects.toThrow(/exceeds/i);
    expect(jsonCanceled).toBe(true);
  });

  it("composes caller AbortSignal with AbortSignal.timeout in safeFetch", async () => {
    const controller = new AbortController();
    let capturedSignal: AbortSignal | undefined;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation((_url, init) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        if (capturedSignal?.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        capturedSignal?.addEventListener(
          "abort",
          () => {
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      });
    });

    const pending = safeFetch(
      "https://api.example.com/v1/slow",
      {
        timeoutMs: 30_000,
        signal: controller.signal,
        fetchImpl: fetchMock,
      },
      (res) => res.status,
    );

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(capturedSignal?.aborted).toBe(false);

    controller.abort(new Error("caller disconnected"));
    await expect(pending).rejects.toThrow();
    expect(capturedSignal?.aborted).toBe(true);
  });

  it("cancels unlocked partially-read response streams in cancelResponseBody", async () => {
    let canceled = false;
    let chunkCount = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunkCount += 1;
        if (chunkCount === 1) {
          controller.enqueue(new TextEncoder().encode("chunk-1"));
          return;
        }
        controller.enqueue(new TextEncoder().encode("chunk-2"));
      },
      cancel() {
        canceled = true;
      },
    });

    const response = new Response(stream, { status: 200 });
    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    await reader?.read();
    reader?.releaseLock();

    expect(response.bodyUsed).toBe(true);
    expect(response.body?.locked).toBe(false);

    await cancelResponseBody(response);
    expect(canceled).toBe(true);
  });

  it("enforces bounded JSON limits on fetchModels, createChatCompletion, and streamChatCompletion JSON fallback", async () => {
    // fetchModels: 64 KiB cap (Content-Length + chunked overflow)
    const modelsHeaderOverflow = createTrackedResponse("{}", {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(64 * 1024 + 1),
      },
    });
    await expect(
      fetchModels(
        { baseUrl: "https://ai.example.com/v1", apiKey: "k" },
        vi.fn<typeof fetch>().mockResolvedValue(modelsHeaderOverflow.response),
      ),
    ).rejects.toThrow(/exceeds/i);
    expect(modelsHeaderOverflow.isCanceled()).toBe(true);

    let modelsChunkCanceled = false;
    const modelsChunkStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(16 * 1024).fill(65));
      },
      cancel() {
        modelsChunkCanceled = true;
      },
    });
    await expect(
      fetchModels(
        { baseUrl: "https://ai.example.com/v1", apiKey: "k" },
        vi
          .fn<typeof fetch>()
          .mockResolvedValue(
            new Response(modelsChunkStream, {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
          ),
      ),
    ).rejects.toThrow(/exceeds/i);
    expect(modelsChunkCanceled).toBe(true);

    // createChatCompletion: 512 KiB cap (Content-Length + chunked overflow)
    const chatHeaderOverflow = createTrackedResponse("{}", {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(512 * 1024 + 1),
      },
    });
    await expect(
      createChatCompletion(
        { baseUrl: "https://ai.example.com/v1", apiKey: "k" },
        { model: "m1", messages: [{ role: "user", content: "hi" }] },
        vi.fn<typeof fetch>().mockResolvedValue(chatHeaderOverflow.response),
      ),
    ).rejects.toThrow(/exceeds/i);
    expect(chatHeaderOverflow.isCanceled()).toBe(true);

    let chatChunkCanceled = false;
    const chatChunkStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64 * 1024).fill(65));
      },
      cancel() {
        chatChunkCanceled = true;
      },
    });
    await expect(
      createChatCompletion(
        { baseUrl: "https://ai.example.com/v1", apiKey: "k" },
        { model: "m1", messages: [{ role: "user", content: "hi" }] },
        vi
          .fn<typeof fetch>()
          .mockResolvedValue(
            new Response(chatChunkStream, {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
          ),
      ),
    ).rejects.toThrow(/exceeds/i);
    expect(chatChunkCanceled).toBe(true);

    // streamChatCompletion JSON fallback: 512 KiB cap (Content-Length + chunked overflow)
    const fallbackHeaderOverflow = createTrackedResponse("{}", {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(512 * 1024 + 1),
      },
    });
    await expect(
      streamChatCompletion(
        { baseUrl: "https://ai.example.com/v1", apiKey: "k" },
        { model: "m1", messages: [{ role: "user", content: "hi" }] },
        () => {},
        vi.fn<typeof fetch>().mockResolvedValue(fallbackHeaderOverflow.response),
      ),
    ).rejects.toThrow(/exceeds/i);
    expect(fallbackHeaderOverflow.isCanceled()).toBe(true);

    let fallbackChunkCanceled = false;
    const fallbackChunkStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64 * 1024).fill(65));
      },
      cancel() {
        fallbackChunkCanceled = true;
      },
    });
    await expect(
      streamChatCompletion(
        { baseUrl: "https://ai.example.com/v1", apiKey: "k" },
        { model: "m1", messages: [{ role: "user", content: "hi" }] },
        () => {},
        vi
          .fn<typeof fetch>()
          .mockResolvedValue(
            new Response(fallbackChunkStream, {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
          ),
      ),
    ).rejects.toThrow(/exceeds/i);
    expect(fallbackChunkCanceled).toBe(true);
  });
});
