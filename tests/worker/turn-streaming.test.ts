import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../../src/worker/crypto.js";
import type { AppEnv } from "../../src/worker/env.js";
import worker from "../../src/worker/index.js";
import { streamChatCompletion } from "../../src/worker/providers/ai/openai-compat.js";
import { createSqliteD1Harness } from "./helpers/sqlite-d1.js";

const BASE_URL = "https://prismoar.example.com";
const SEED_SQL = readFileSync(new URL("../../migrations/0002_seed_config.sql", import.meta.url), "utf8");

interface SseEvent {
  readonly event: string;
  readonly data: Record<string, unknown>;
}

function parseSseBody(raw: string): SseEvent[] {
  const events: SseEvent[] = [];
  for (const block of raw.replace(/\r\n/g, "\n").split("\n\n")) {
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.length === 0 || line.startsWith(":")) {
        continue;
      }
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) {
      events.push({
        event: eventName,
        data: JSON.parse(dataLines.join("\n")) as Record<string, unknown>,
      });
    }
  }
  return events;
}

function createByteStream(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

function splitUtf8Chunks(text: string, splitPoints: readonly number[]): Uint8Array[] {
  const bytes = new TextEncoder().encode(text);
  const chunks: Uint8Array[] = [];
  let cursor = 0;
  for (const point of splitPoints) {
    if (point > cursor && point < bytes.byteLength) {
      chunks.push(bytes.slice(cursor, point));
      cursor = point;
    }
  }
  chunks.push(bytes.slice(cursor));
  return chunks;
}

async function createStreamHarness(overrides: Partial<AppEnv> = {}): Promise<{
  readonly sqlite: DatabaseSync;
  readonly env: AppEnv;
  readonly userId: string;
  readonly threadId: string;
  readonly cookieHeader: string;
  readonly csrfToken: string;
}> {
  const { sqlite, db } = createSqliteD1Harness();
  sqlite.exec(SEED_SQL);

  const now = Date.now();
  const userId = "usr_stream_1";
  const threadId = "thr_stream_1";
  const rawSession = "session_token_stream_test";
  const rawCsrf = "csrf_token_stream_test";
  const sessionHash = await sha256Hex(rawSession);
  const csrfHash = await sha256Hex(rawCsrf);

  sqlite
    .prepare(`INSERT INTO users (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)`)
    .run(userId, "Stream Tester", now, now);
  sqlite
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, csrf_hash, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(sessionHash, userId, csrfHash, now + 86_400_000, now);
  sqlite
    .prepare(
      `INSERT INTO threads (id, user_id, title, title_source, mode, last_activity_at, expires_at, created_at)
       VALUES (?, ?, 'SQLite WAL Basics', 'manual', 'guided_chat', ?, ?, ?)`,
    )
    .run(threadId, userId, now, now + 86_400_000, now);
  sqlite
    .prepare(
      `INSERT INTO user_preferences (user_id, moderation_opt_out, updated_at)
       VALUES (?, 1, ?)`,
    )
    .run(userId, now);
  sqlite
    .prepare(
      `INSERT OR REPLACE INTO app_settings (key, value_json, updated_at)
       VALUES ('credits.daily_limit_inr', '25', ?),
              ('credits.expires_at', '"2099-01-01T00:00:00Z"', ?)`,
    )
    .run(now, now);

  return {
    sqlite,
    env: {
      DB: db,
      APP_ORIGIN: BASE_URL,
      HOSTED_AI_BASE_URL: "https://api.sarvam.ai/v2",
      SARVAM_API_KEY: "hosted-stream-key",
      ...overrides,
    },
    userId,
    threadId,
    cookieHeader: `__Host-session=${rawSession}; __Host-csrf=${rawCsrf}`,
    csrfToken: rawCsrf,
  };
}

function makeWaitUntilCtx(): { readonly ctx: ExecutionContext; readonly flush: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    passThroughOnException() {
      // No-op in unit test context.
    },
  } as unknown as ExecutionContext;
  return {
    ctx,
    async flush() {
      await Promise.allSettled(pending);
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("streamChatCompletion", () => {
  it("streams SSE deltas across CRLF, keepalives, split UTF-8, choices: [] usage, and [DONE]", async () => {
    const sseText = [
      ": keepalive",
      'data: {"model":"sarvam-105b","choices":[{"delta":{"content":"Hello "}}]}',
      'data: {"model":"sarvam-105b","choices":[{"delta":{"content":"नमस्ते"},"finish_reason":"stop"}]}',
      'data: {"model":"sarvam-105b","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":8,"total_tokens":20}}',
      "data: [DONE]",
      "",
    ].join("\r\n\r\n");

    const hindiIdx = new TextEncoder().encode(sseText).indexOf(0xe0);
    expect(hindiIdx).toBeGreaterThan(0);

    const chunks = splitUtf8Chunks(sseText, [18, hindiIdx + 1, hindiIdx + 4, hindiIdx + 25]);
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const reqBody = JSON.parse(String(init?.body ?? "{}")) as {
        stream?: boolean;
        stream_options?: { include_usage?: boolean };
      };
      expect(reqBody.stream).toBe(true);
      expect(reqBody.stream_options?.include_usage).toBe(true);
      return new Response(createByteStream(chunks), {
        status: 200,
        headers: { "Content-Type": "text/event-stream; charset=utf-8" },
      });
    });

    const deltas: string[] = [];
    const result = await streamChatCompletion(
      { baseUrl: "https://api.sarvam.ai/v2", apiKey: "sk-test" },
      { model: "sarvam-105b", messages: [{ role: "user", content: "Hi" }] },
      (delta) => {
        deltas.push(delta);
      },
      fetchMock,
    );

    expect(deltas).toEqual(["Hello ", "नमस्ते"]);
    expect(result).toEqual({
      model: "sarvam-105b",
      content: "Hello नमस्ते",
      finishReason: "stop",
      usage: { promptTokens: 12, completionTokens: 8, totalTokens: 20 },
    });
  });

  it("isolates UTF-8 decoder state across concurrent streams", async () => {
    const payloadA = 'data: {"choices":[{"delta":{"content":"नम"}}]}\n\ndata: [DONE]\n\n';
    const payloadB = 'data: {"choices":[{"delta":{"content":"कख"}}]}\n\ndata: [DONE]\n\n';
    const bytesA = new TextEncoder().encode(payloadA);
    const bytesB = new TextEncoder().encode(payloadB);
    const startA = bytesA.indexOf(0xe0);
    const startB = bytesB.indexOf(0xe0);

    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const isA = String(init?.body ?? "").includes("stream-a");
      const bytes = isA ? bytesA : bytesB;
      const split = isA ? startA + 1 : startB + 2;
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(bytes.slice(0, split));
          await new Promise((resolve) => setTimeout(resolve, isA ? 15 : 5));
          controller.enqueue(bytes.slice(split));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    });

    const [resA, resB] = await Promise.all([
      streamChatCompletion(
        { baseUrl: "https://api.sarvam.ai/v2", apiKey: "k" },
        { model: "sarvam-105b", messages: [{ role: "user", content: "stream-a" }] },
        () => {},
        fetchMock,
      ),
      streamChatCompletion(
        { baseUrl: "https://api.sarvam.ai/v2", apiKey: "k" },
        { model: "sarvam-105b", messages: [{ role: "user", content: "stream-b" }] },
        () => {},
        fetchMock,
      ),
    ]);

    expect(resA.content).toBe("नम");
    expect(resB.content).toBe("कख");
  });

  it("falls back cleanly when upstream replies with application/json 200", async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            model: "sarvam-105b",
            choices: [{ message: { content: "Buffered answer" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    const deltas: string[] = [];
    const result = await streamChatCompletion(
      { baseUrl: "https://api.sarvam.ai/v2", apiKey: "sk-test" },
      { model: "sarvam-105b", messages: [{ role: "user", content: "Hi" }] },
      (delta) => {
        deltas.push(delta);
      },
      fetchMock,
    );
    expect(deltas).toEqual(["Buffered answer"]);
    expect(result.content).toBe("Buffered answer");
    expect(result.usage.totalTokens).toBe(8);
  });

  it("throws when upstream returns non-200 status", async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response("nope", { status: 503 }),
    );
    await expect(
      streamChatCompletion(
        { baseUrl: "https://api.sarvam.ai/v2", apiKey: "sk-test" },
        { model: "sarvam-105b", messages: [{ role: "user", content: "Hi" }] },
        () => {},
        fetchMock,
      ),
    ).rejects.toThrow("status 503");
  });

  it("coalesces multiple deltas per reader.read() chunk, flushes before mid-chunk [DONE], and flushes trailing tail lines", async () => {
    const encoder = new TextEncoder();

    // Case 1: Multiple delta frames in one chunk coalesce into one onDelta call,
    // and mid-chunk [DONE] flushes pending deltas before returning.
    const coalescedChunks = [
      encoder.encode(
        [
          'data: {"model":"sarvam-105b","choices":[{"delta":{"content":"Alpha "}}]}',
          'data: {"model":"sarvam-105b","choices":[{"delta":{"content":"Beta "}}]}',
          'data: {"model":"sarvam-105b","choices":[{"delta":{"content":"Gamma"}}]}',
          "",
        ].join("\n\n"),
      ),
      encoder.encode(
        [
          'data: {"model":"sarvam-105b","choices":[{"delta":{"content":" Delta"}}]}',
          'data: {"model":"sarvam-105b","choices":[{"delta":{"content":"!"},"finish_reason":"stop"}]}',
          "data: [DONE]",
          'data: {"model":"sarvam-105b","choices":[{"delta":{"content":" IGNORED"}}]}',
          "",
        ].join("\n\n"),
      ),
    ];
    const coalescedFetch = vi.fn<typeof fetch>(
      async () =>
        new Response(createByteStream(coalescedChunks), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
    );

    const coalescedDeltas: string[] = [];
    const coalescedRes = await streamChatCompletion(
      { baseUrl: "https://api.sarvam.ai/v2", apiKey: "sk-test" },
      { model: "sarvam-105b", messages: [{ role: "user", content: "Hi" }] },
      (delta) => {
        coalescedDeltas.push(delta);
      },
      coalescedFetch,
    );
    expect(coalescedDeltas).toEqual(["Alpha Beta Gamma", " Delta!"]);
    expect(coalescedRes.content).toBe("Alpha Beta Gamma Delta!");

    // Case 2: Trailing tail line without a trailing blank line is flushed on EOF.
    const tailFetch = vi.fn<typeof fetch>(
      async () =>
        new Response(
          createByteStream([
            encoder.encode(
              'data: {"model":"sarvam-105b","choices":[{"delta":{"content":"Tail ok"},"finish_reason":"stop"}]}',
            ),
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        ),
    );
    const tailDeltas: string[] = [];
    const tailRes = await streamChatCompletion(
      { baseUrl: "https://api.sarvam.ai/v2", apiKey: "sk-test" },
      { model: "sarvam-105b", messages: [{ role: "user", content: "Hi" }] },
      async (delta) => {
        await Promise.resolve();
        tailDeltas.push(delta);
      },
      tailFetch,
    );
    expect(tailDeltas).toEqual(["Tail ok"]);
    expect(tailRes.content).toBe("Tail ok");
  });
});

describe("POST /api/threads/:id/turn SSE streaming", () => {
  it("streams start, delta, and done events, runs Prism in parallel, persists D1, and settles credits", async () => {
    const harness = await createStreamHarness({
      PRISM_BASE_URL: "https://prism.sarvam.ai",
    });
    const now = Date.now();
    harness.sqlite
      .prepare(
        `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
         VALUES ('msg_prev_1', ?, 'user', 'Prior question', 4, ?),
                ('msg_prev_2', ?, 'assistant', 'Prior reply', 4, ?)`,
      )
      .run(harness.threadId, now - 2000, harness.threadId, now - 1000);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("prism.sarvam.ai")) {
        expect(new Headers(init?.headers).get("api-subscription-key")).toBe("hosted-stream-key");
        return new Response(
          JSON.stringify({
            model: "sarvam-prism",
            answers: {
              route: {
                choice: "detour",
                confidence: 0.91,
                probabilities: { on_topic: 0.05, detour: 0.91, clarify: 0.04 },
              },
              off_topic: {
                noul: 0.88,
              },
            },
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      const reqBody = JSON.parse(String(init?.body ?? "{}")) as { stream?: boolean };
      expect(reqBody.stream).toBe(true);
      const encoder = new TextEncoder();
      const firstChunk = 'data: {"model":"sarvam-105b","choices":[{"delta":{"content":"First "}}]}\n\n';
      const secondChunk = [
        'data: {"model":"sarvam-105b","choices":[{"delta":{"content":"chunk"},"finish_reason":"stop"}]}',
        'data: {"model":"sarvam-105b","choices":[],"usage":{"prompt_tokens":20,"completion_tokens":5,"total_tokens":25}}',
        "data: [DONE]",
        "",
      ].join("\n\n");
      return new Response(
        createByteStream([encoder.encode(firstChunk), encoder.encode(secondChunk)]),
        {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        },
      );
    });

    const { ctx, flush } = makeWaitUntilCtx();
    const res = await worker.fetch(
      new Request(`${BASE_URL}/api/threads/${harness.threadId}/turn`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          Origin: BASE_URL,
          Cookie: harness.cookieHeader,
          "X-CSRF-Token": harness.csrfToken,
        },
        body: JSON.stringify({
          message: "Wait how do laundry detergents work?",
          model: "sarvam-105b",
          contextLength: 128000,
          activeNodeContext: "checkpoint: WAL framing",
          stream: true,
        }),
      }),
      harness.env,
      ctx,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/event-stream");
    expect(res.headers.get("X-Accel-Buffering")).toBe("no");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("X-Request-Id")).toBeTruthy();

    const bodyText = await res.text();
    await flush();

    const events = parseSseBody(bodyText);
    expect(events.map((e) => e.event)).toEqual(["start", "delta", "delta", "done"]);
    expect(events[1]?.data["text"]).toBe("First ");
    expect(events[2]?.data["text"]).toBe("chunk");
    const done = events[3]?.data;
    const assistantMsg = done?.["assistantMessage"] as Record<string, unknown>;
    expect(assistantMsg["contentText"]).toBe("First chunk");
    expect((done?.["decision"] as Record<string, unknown>)?.["route"]).toBe("detour");

    const rows = harness.sqlite
      .prepare(`SELECT role, content_text FROM messages WHERE thread_id = ? ORDER BY created_at ASC, id ASC`)
      .all(harness.threadId) as Array<{ role: string; content_text: string }>;
    expect(rows.some((r) => r.role === "assistant" && r.content_text === "First chunk")).toBe(true);

    const reservation = harness.sqlite
      .prepare(`SELECT status FROM credit_reservations WHERE user_id = ? LIMIT 1`)
      .get(harness.userId) as { status: string } | undefined;
    expect(reservation?.status).toBe("settled");
  });

  it("emits event: error and releases hosted credits when upstream streaming fails", async () => {
    const harness = await createStreamHarness();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("upstream down", { status: 502 }));

    const { ctx, flush } = makeWaitUntilCtx();
    const res = await worker.fetch(
      new Request(`${BASE_URL}/api/threads/${harness.threadId}/turn`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          Origin: BASE_URL,
          Cookie: harness.cookieHeader,
          "X-CSRF-Token": harness.csrfToken,
        },
        body: JSON.stringify({
          message: "Explain WAL checkpoints",
          model: "sarvam-105b",
          stream: true,
        }),
      }),
      harness.env,
      ctx,
    );

    expect(res.status).toBe(200);
    const events = parseSseBody(await res.text());
    await flush();

    expect(events[0]?.event).toBe("start");
    expect(events[events.length - 1]?.event).toBe("error");
    expect(events[events.length - 1]?.data["responseCode"]).toBe("TURN_UPSTREAM_FAILED");

    const reservation = harness.sqlite
      .prepare(`SELECT status FROM credit_reservations WHERE user_id = ? LIMIT 1`)
      .get(harness.userId) as { status: string } | undefined;
    expect(reservation?.status).toBe("released");
  });

  it("returns JSON ApiEnvelope for pre-stream 401 and 402 even when Accept: text/event-stream is set", async () => {
    const harness = await createStreamHarness();
    const { ctx, flush } = makeWaitUntilCtx();

    const unauthRes = await worker.fetch(
      new Request(`${BASE_URL}/api/threads/${harness.threadId}/turn`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          Origin: BASE_URL,
        },
        body: JSON.stringify({ message: "Hi", model: "sarvam-105b", stream: true }),
      }),
      harness.env,
      ctx,
    );
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get("Content-Type")).toContain("application/json");
    const unauthBody = (await unauthRes.json()) as { responseCode: string };
    expect(unauthBody.responseCode).toBe("UNAUTHENTICATED");

    harness.sqlite
      .prepare(
        `UPDATE app_settings SET value_json = '0.1' WHERE key = 'credits.daily_limit_inr'`,
      )
      .run();

    const exhaustedRes = await worker.fetch(
      new Request(`${BASE_URL}/api/threads/${harness.threadId}/turn`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          Origin: BASE_URL,
          Cookie: harness.cookieHeader,
          "X-CSRF-Token": harness.csrfToken,
        },
        body: JSON.stringify({ message: "Hi", model: "sarvam-105b", stream: true }),
      }),
      harness.env,
      ctx,
    );
    await flush();

    expect(exhaustedRes.status).toBe(429);
    expect(exhaustedRes.headers.get("Content-Type")).toContain("application/json");
    const logRow = harness.sqlite
      .prepare(`SELECT response_code FROM request_logs WHERE request_id = ?`)
      .get(exhaustedRes.headers.get("X-Request-Id") ?? "") as { response_code: string } | undefined;
    expect(logRow?.response_code).toBe("DAILY_CREDIT_LIMIT_REACHED");

    const reservationCount = harness.sqlite
      .prepare(`SELECT COUNT(*) AS cnt FROM credit_reservations WHERE user_id = ?`)
      .get(harness.userId) as { cnt: number };
    const messageCount = harness.sqlite
      .prepare(`SELECT COUNT(*) AS cnt FROM messages WHERE thread_id = ?`)
      .get(harness.threadId) as { cnt: number };
    const ftsCount = harness.sqlite
      .prepare(`SELECT COUNT(*) AS cnt FROM messages_fts WHERE thread_id = ?`)
      .get(harness.threadId) as { cnt: number };
    const balance = harness.sqlite
      .prepare(`SELECT reserved_inr FROM credit_balances WHERE user_id = ? LIMIT 1`)
      .get(harness.userId) as { reserved_inr: number } | undefined;
    expect(reservationCount.cnt).toBe(0);
    expect(messageCount.cnt).toBe(0);
    expect(ftsCount.cnt).toBe(0);
    expect(balance?.reserved_inr ?? 0).toBe(0);
  });

  it("keeps standard JSON ApiEnvelope when caller omits stream/Accept or supplies Idempotency-Key", async () => {
    const harness = await createStreamHarness();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          model: "sarvam-105b",
          choices: [{ message: { content: "Non-stream reply" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const { ctx, flush } = makeWaitUntilCtx();
    const res = await worker.fetch(
      new Request(`${BASE_URL}/api/threads/${harness.threadId}/turn`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          "Idempotency-Key": "idem-stream-skip-1",
          Origin: BASE_URL,
          Cookie: harness.cookieHeader,
          "X-CSRF-Token": harness.csrfToken,
        },
        body: JSON.stringify({
          message: "Keep JSON",
          model: "sarvam-105b",
          stream: true,
        }),
      }),
      harness.env,
      ctx,
    );
    await flush();

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    const body = (await res.json()) as {
      success: boolean;
      data: { assistantMessage: { contentText: string } };
    };
    expect(body.success).toBe(true);
    expect(body.data.assistantMessage.contentText).toBe("Non-stream reply");
  });
});

describe("streamChatCompletion SSE hardening and cancellation", () => {
  it("cancels upstream reader immediately on [DONE] without pulling trailing chunks", async () => {
    let pulls = 0;
    let canceled = false;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          if (pulls === 1) {
            controller.enqueue(
              encoder.encode(
                'data: {"choices":[{"delta":{"content":"Done fast"}}]}\n\ndata: [DONE]\n\n',
              ),
            );
            return;
          }
          controller.enqueue(encoder.encode(": trailing keepalive\n\n"));
        },
        cancel() {
          canceled = true;
        },
      },
      new CountQueuingStrategy({ highWaterMark: 0 }),
    );

    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
    );

    const deltas: string[] = [];
    const result = await streamChatCompletion(
      { baseUrl: "https://api.sarvam.ai/v2", apiKey: "sk-test" },
      { model: "sarvam-105b", messages: [{ role: "user", content: "Hi" }] },
      (delta) => {
        deltas.push(delta);
      },
      fetchMock,
    );

    expect(result.content).toBe("Done fast");
    expect(deltas).toEqual(["Done fast"]);
    expect(canceled).toBe(true);
    expect(pulls).toBe(1);
  });

  it("enforces the 2 MiB total SSE byte cap and cancels the upstream reader", async () => {
    let canceled = false;
    let pulls = 0;
    const chunk = new TextEncoder().encode(`: ${"k".repeat(32 * 1024 - 4)}\n\n`);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls > 100) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
      cancel() {
        canceled = true;
      },
    });

    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
    );

    await expect(
      streamChatCompletion(
        { baseUrl: "https://api.sarvam.ai/v2", apiKey: "sk-test" },
        { model: "sarvam-105b", messages: [{ role: "user", content: "Hi" }] },
        () => {},
        fetchMock,
      ),
    ).rejects.toThrow(/exceeds/i);
    expect(canceled).toBe(true);
    expect(pulls).toBeLessThan(100);
  });

  it("enforces the 64 KiB single SSE line cap and cancels the upstream reader", async () => {
    let canceled = false;
    const hugeLine = `data: {"choices":[{"delta":{"content":"${"a".repeat(65 * 1024)}"}}]}\n\n`;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(hugeLine));
      },
      cancel() {
        canceled = true;
      },
    });

    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
    );

    await expect(
      streamChatCompletion(
        { baseUrl: "https://api.sarvam.ai/v2", apiKey: "sk-test" },
        { model: "sarvam-105b", messages: [{ role: "user", content: "Hi" }] },
        () => {},
        fetchMock,
      ),
    ).rejects.toThrow(/exceeds/i);
    expect(canceled).toBe(true);
  });

  it("enforces the 512 KiB accumulated SSE content cap and cancels the upstream reader", async () => {
    let canceled = false;
    let pulls = 0;
    const piece = "x".repeat(16 * 1024);
    const frame = new TextEncoder().encode(
      `data: {"choices":[{"delta":{"content":"${piece}"}}]}\n\n`,
    );
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls > 64) {
          controller.close();
          return;
        }
        controller.enqueue(frame);
      },
      cancel() {
        canceled = true;
      },
    });

    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
    );

    await expect(
      streamChatCompletion(
        { baseUrl: "https://api.sarvam.ai/v2", apiKey: "sk-test" },
        { model: "sarvam-105b", messages: [{ role: "user", content: "Hi" }] },
        () => {},
        fetchMock,
      ),
    ).rejects.toThrow(/exceeds/i);
    expect(canceled).toBe(true);
    expect(pulls).toBeLessThan(64);
  });
});

describe("POST /api/threads/:id/turn disconnect aborts and shared pipeline parity", () => {
  it("aborts in-flight streamChatCompletion and generateThreadTitle on request signal abort and releases credits", async () => {
    const harness = await createStreamHarness();
    harness.sqlite
      .prepare(`UPDATE threads SET title_source = 'pending' WHERE id = ?`)
      .run(harness.threadId);

    const observedSignals: AbortSignal[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      const sig = init?.signal;
      if (sig instanceof AbortSignal) {
        observedSignals.push(sig);
      }
      return new Promise<Response>((_resolve, reject) => {
        if (sig?.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        sig?.addEventListener(
          "abort",
          () => {
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      });
    });

    const reqAbort = new AbortController();
    const { ctx, flush } = makeWaitUntilCtx();
    const res = await worker.fetch(
      new Request(`${BASE_URL}/api/threads/${harness.threadId}/turn`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          Origin: BASE_URL,
          Cookie: harness.cookieHeader,
          "X-CSRF-Token": harness.csrfToken,
        },
        body: JSON.stringify({
          message: "Explain abort propagation",
          model: "sarvam-105b",
          stream: true,
        }),
        signal: reqAbort.signal,
      }),
      harness.env,
      ctx,
    );

    expect(res.status).toBe(200);
    // Read the initial start event so runStream proceeds to outbound fetches (completion + title).
    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    await reader?.read();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(observedSignals.length).toBe(2);

    reqAbort.abort();
    await flush();

    expect(observedSignals.every((s) => s.aborted)).toBe(true);
    await reader?.cancel();
    const reservation = harness.sqlite
      .prepare(`SELECT status FROM credit_reservations WHERE user_id = ? LIMIT 1`)
      .get(harness.userId) as { status: string } | undefined;
    expect(reservation?.status).toBe("released");
  });

  it("aborts in-flight streamChatCompletion and classifyTurnWithPrism on response stream cancel and runs failure settlement", async () => {
    const harness = await createStreamHarness({
      PRISM_BASE_URL: "https://prism.sarvam.ai",
    });
    const now = Date.now();
    harness.sqlite
      .prepare(
        `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
         VALUES ('msg_p1', ?, 'user', 'Prior question', 4, ?),
                ('msg_p2', ?, 'assistant', 'Prior reply', 4, ?)`,
      )
      .run(harness.threadId, now - 2000, harness.threadId, now - 1000);

    const observedSignals: AbortSignal[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      const sig = init?.signal;
      if (sig instanceof AbortSignal) {
        observedSignals.push(sig);
      }
      return new Promise<Response>((_resolve, reject) => {
        if (sig?.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        sig?.addEventListener(
          "abort",
          () => {
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      });
    });

    const { ctx, flush } = makeWaitUntilCtx();
    const res = await worker.fetch(
      new Request(`${BASE_URL}/api/threads/${harness.threadId}/turn`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          Origin: BASE_URL,
          Cookie: harness.cookieHeader,
          "X-CSRF-Token": harness.csrfToken,
        },
        body: JSON.stringify({
          message: "Cancel my stream mid-flight",
          model: "sarvam-105b",
          stream: true,
        }),
      }),
      harness.env,
      ctx,
    );

    expect(res.status).toBe(200);
    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    await reader?.read();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(observedSignals.length).toBe(2);

    await reader?.cancel();
    await flush();

    expect(observedSignals.every((s) => s.aborted)).toBe(true);
    const reservation = harness.sqlite
      .prepare(`SELECT status FROM credit_reservations WHERE user_id = ? LIMIT 1`)
      .get(harness.userId) as { status: string } | undefined;
    expect(reservation?.status).toBe("released");
  });

  it("rolls back Wave 2 atomically on D1 failure without manual compensating UPDATE on both SSE and JSON paths", async () => {
    for (const wantsStream of [true, false]) {
      const harness = await createStreamHarness();
      const baseDb = harness.env.DB;
      if (baseDb === undefined) {
        throw new Error("Expected DB in stream harness");
      }
      const origBatch = baseDb.batch.bind(baseDb);
      const origPrepare = baseDb.prepare.bind(baseDb);
      let batchCalls = 0;
      let manualCompensationUpdates = 0;
      const wrappedDb = {
        prepare(sql: string) {
          if (
            sql.includes("UPDATE credit_balances") &&
            sql.includes("MAX(0, reserved_inr - ?1)")
          ) {
            manualCompensationUpdates += 1;
          }
          return origPrepare(sql);
        },
        async batch(stmts: D1PreparedStatement[]) {
          batchCalls += 1;
          // Batch 1 = preflight, Batch 2 = Wave 2 (credit reservation + user message + prompts + precheck + recent)
          if (batchCalls === 2) {
            throw new Error("Simulated Wave 2 D1 failure");
          }
          return origBatch(stmts);
        },
      } as unknown as D1Database;

      const { ctx, flush } = makeWaitUntilCtx();
      const res = await worker.fetch(
        new Request(`${BASE_URL}/api/threads/${harness.threadId}/turn`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(wantsStream ? { Accept: "text/event-stream" } : {}),
            Origin: BASE_URL,
            Cookie: harness.cookieHeader,
            "X-CSRF-Token": harness.csrfToken,
          },
          body: JSON.stringify({
            message: "Trigger wave 2 rollback",
            model: "sarvam-105b",
            ...(wantsStream ? { stream: true } : {}),
          }),
        }),
        { ...harness.env, DB: wrappedDb },
        ctx,
      );
      await flush();

      expect(res.status).toBe(500);
      const body = (await res.json()) as { responseCode: string };
      expect(body.responseCode).toBe("CREDIT_RESERVATION_FAILED");
      expect(manualCompensationUpdates).toBe(0);

      const balance = harness.sqlite
        .prepare(`SELECT reserved_inr FROM credit_balances WHERE user_id = ? LIMIT 1`)
        .get(harness.userId) as { reserved_inr: number } | undefined;
      expect(balance?.reserved_inr ?? 0).toBe(0);
      const reservationCount = harness.sqlite
        .prepare(`SELECT COUNT(*) AS cnt FROM credit_reservations WHERE user_id = ?`)
        .get(harness.userId) as { cnt: number };
      const messageCount = harness.sqlite
        .prepare(`SELECT COUNT(*) AS cnt FROM messages WHERE thread_id = ?`)
        .get(harness.threadId) as { cnt: number };
      expect(reservationCount.cnt).toBe(0);
      expect(messageCount.cnt).toBe(0);
    }
  });

  it("bills identical zero-usage fallback actual_inr across SSE and JSON turns", async () => {
    const settledAmounts: number[] = [];

    for (const wantsStream of [true, false]) {
      const harness = await createStreamHarness();
      const replyText = "Zero usage fallback parity test reply ".repeat(40);

      vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        if (wantsStream) {
          const sse = [
            `data: ${JSON.stringify({
              model: "sarvam-105b",
              choices: [{ delta: { content: replyText }, finish_reason: "stop" }],
              usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
            })}`,
            "data: [DONE]",
            "",
          ].join("\n\n");
          return new Response(createByteStream([new TextEncoder().encode(sse)]), {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        return new Response(
          JSON.stringify({
            model: "sarvam-105b",
            choices: [{ message: { content: replyText }, finish_reason: "stop" }],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      });

      const { ctx, flush } = makeWaitUntilCtx();
      const res = await worker.fetch(
        new Request(`${BASE_URL}/api/threads/${harness.threadId}/turn`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(wantsStream ? { Accept: "text/event-stream" } : {}),
            Origin: BASE_URL,
            Cookie: harness.cookieHeader,
            "X-CSRF-Token": harness.csrfToken,
          },
          body: JSON.stringify({
            message: "Explain zero usage fallback billing parity in detail.",
            model: "sarvam-105b",
            ...(wantsStream ? { stream: true } : {}),
          }),
        }),
        harness.env,
        ctx,
      );

      expect(res.status).toBe(200);
      await res.text();
      await flush();

      const reservation = harness.sqlite
        .prepare(`SELECT status, actual_inr FROM credit_reservations WHERE user_id = ? LIMIT 1`)
        .get(harness.userId) as { status: string; actual_inr: number } | undefined;
      expect(reservation?.status).toBe("settled");
      expect(reservation?.actual_inr).toBeGreaterThan(0.01);
      settledAmounts.push(reservation?.actual_inr ?? 0);
      vi.restoreAllMocks();
    }

    expect(settledAmounts[0]).toBe(settledAmounts[1]);
  });

  it("still emits SSE error event when credit release throws a D1 error", async () => {
    const harness = await createStreamHarness();
    const baseDb = harness.env.DB;
    if (baseDb === undefined) {
      throw new Error("Expected DB in stream harness");
    }
    const origBatch = baseDb.batch.bind(baseDb);
    let batchCalls = 0;
    const wrappedDb = {
      prepare: baseDb.prepare.bind(baseDb),
      async batch(stmts: D1PreparedStatement[]) {
        batchCalls += 1;
        // Batch 1 = preflight, Batch 2 = Wave 2, Batch 3 = settleOrReleaseOnTurnFailure
        if (batchCalls === 3) {
          throw new Error("Simulated D1 failure during credit release");
        }
        return origBatch(stmts);
      },
    } as unknown as D1Database;

    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("upstream down", { status: 502 }));

    const { ctx, flush } = makeWaitUntilCtx();
    const res = await worker.fetch(
      new Request(`${BASE_URL}/api/threads/${harness.threadId}/turn`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          Origin: BASE_URL,
          Cookie: harness.cookieHeader,
          "X-CSRF-Token": harness.csrfToken,
        },
        body: JSON.stringify({
          message: "Trigger credit release failure",
          model: "sarvam-105b",
          stream: true,
        }),
      }),
      { ...harness.env, DB: wrappedDb },
      ctx,
    );

    expect(res.status).toBe(200);
    const events = parseSseBody(await res.text());
    await flush();

    expect(events[0]?.event).toBe("start");
    expect(events[events.length - 1]?.event).toBe("error");
    expect(events[events.length - 1]?.data["responseCode"]).toBe("TURN_UPSTREAM_FAILED");
  });

  it("persists structured failure diagnostics to request_logs when async runStream fails after 200 SSE headers", async () => {
    const harness = await createStreamHarness();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("upstream failure", { status: 503 }));

    const { ctx, flush } = makeWaitUntilCtx();
    const res = await worker.fetch(
      new Request(`${BASE_URL}/api/threads/${harness.threadId}/turn`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          Origin: BASE_URL,
          Cookie: harness.cookieHeader,
          "X-CSRF-Token": harness.csrfToken,
        },
        body: JSON.stringify({
          message: "Trigger async SSE failure log",
          model: "sarvam-105b",
          stream: true,
        }),
      }),
      harness.env,
      ctx,
    );

    expect(res.status).toBe(200);
    const requestId = res.headers.get("X-Request-Id") ?? "";
    expect(requestId.length).toBeGreaterThan(0);

    const events = parseSseBody(await res.text());
    await flush();

    expect(events[events.length - 1]?.event).toBe("error");

    const logRow = harness.sqlite
      .prepare(`SELECT status_code, response_code, debug_json FROM request_logs WHERE request_id = ?`)
      .get(requestId) as
      | { status_code: number; response_code: string; debug_json: string | null }
      | undefined;
    expect(logRow?.status_code).toBe(502);
    expect(logRow?.response_code).toBe("TURN_UPSTREAM_FAILED");
    expect(logRow?.debug_json).toBeTruthy();
    const debugParsed = JSON.parse(logRow?.debug_json ?? "{}") as Record<string, unknown>;
    expect(debugParsed["stage"]).toBe("turn_upstream");
    expect(debugParsed["upstreamStatus"]).toBe(503);
  });

  it("sends messages 6 through 45 in ascending chronological order when a thread has 45 uncompacted messages", async () => {
    const harness = await createStreamHarness();
    const baseTime = Date.now() - 100_000;
    const insertMsg = harness.sqlite.prepare(
      `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (let i = 1; i <= 44; i += 1) {
      const padded = String(i).padStart(3, "0");
      insertMsg.run(
        `msg_hist_${padded}`,
        harness.threadId,
        i % 2 === 1 ? "user" : "assistant",
        `Message ${i}`,
        10,
        baseTime + i * 1_000,
      );
    }

    let capturedMessages: Array<{ role: string; content: string }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const rawBody = typeof init?.body === "string" ? init.body : "{}";
      const parsed = JSON.parse(rawBody) as { messages?: Array<{ role: string; content: string }> };
      capturedMessages = parsed.messages ?? [];
      return new Response(
        JSON.stringify({
          model: "sarvam-105b",
          choices: [{ message: { content: "Acknowledged message 45" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 120, completion_tokens: 12, total_tokens: 132 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const { ctx, flush } = makeWaitUntilCtx();
    const res = await worker.fetch(
      new Request(`${BASE_URL}/api/threads/${harness.threadId}/turn`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: BASE_URL,
          Cookie: harness.cookieHeader,
          "X-CSRF-Token": harness.csrfToken,
        },
        body: JSON.stringify({
          message: "Message 45",
          model: "sarvam-105b",
        }),
      }),
      harness.env,
      ctx,
    );
    await flush();

    expect(res.status).toBe(200);
    expect(capturedMessages[0]?.role).toBe("system");
    const nonSystem = capturedMessages.slice(1);
    expect(nonSystem).toHaveLength(40);
    expect(nonSystem.map((m) => m.content)).toEqual(
      Array.from({ length: 40 }, (_, idx) => `Message ${6 + idx}`),
    );
  });

  it("returns retryable HTTP 500 TURN_PREPARATION_FAILED on BYOK Wave 2 batch failure across SSE and JSON paths", async () => {
    for (const wantsStream of [true, false]) {
      const harness = await createStreamHarness();
      const baseDb = harness.env.DB;
      if (baseDb === undefined) {
        throw new Error("Expected DB in stream harness");
      }
      const origBatch = baseDb.batch.bind(baseDb);
      const origPrepare = baseDb.prepare.bind(baseDb);
      let batchCalls = 0;
      const wrappedDb = {
        prepare(sql: string) {
          return origPrepare(sql);
        },
        async batch(stmts: D1PreparedStatement[]) {
          batchCalls += 1;
          // Batch 1 = preflight, Batch 2 = Wave 2 (user message + prompts + precheck + recent)
          if (batchCalls === 2) {
            throw new Error("Simulated BYOK Wave 2 D1 failure");
          }
          return origBatch(stmts);
        },
      } as unknown as D1Database;

      const { ctx, flush } = makeWaitUntilCtx();
      const res = await worker.fetch(
        new Request(`${BASE_URL}/api/threads/${harness.threadId}/turn`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(wantsStream ? { Accept: "text/event-stream" } : {}),
            Origin: BASE_URL,
            Cookie: harness.cookieHeader,
            "X-CSRF-Token": harness.csrfToken,
            "X-Sarvam-Key": "byok_test_key_1234",
          },
          body: JSON.stringify({
            message: "Trigger BYOK wave 2 failure",
            model: "sarvam-105b",
            ...(wantsStream ? { stream: true } : {}),
          }),
        }),
        { ...harness.env, DB: wrappedDb },
        ctx,
      );
      await flush();

      expect(res.status).toBe(500);
      const body = (await res.json()) as {
        responseCode: string;
        error: { code: string; retryable: boolean } | null;
      };
      expect(body.responseCode).toBe("TURN_PREPARATION_FAILED");
      expect(body.error?.code).toBe("TURN_PREPARATION_FAILED");
      expect(body.error?.retryable).toBe(true);

      const messageCount = harness.sqlite
        .prepare(`SELECT COUNT(*) AS cnt FROM messages WHERE thread_id = ?`)
        .get(harness.threadId) as { cnt: number };
      expect(messageCount.cnt).toBe(0);
    }
  });
});
