import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../../src/worker/crypto.js";
import type { AppEnv } from "../../src/worker/env.js";
import worker from "../../src/worker/index.js";
import { clearHostedModelsCache } from "../../src/worker/routes/workspace.js";
import { createSqliteD1Harness } from "./helpers/sqlite-d1.js";

const BASE_URL = "https://prismoar.example.com";
const SEED_SQL = readFileSync(new URL("../../migrations/0002_seed_config.sql", import.meta.url), "utf8");

interface TestHarness {
  readonly sqlite: DatabaseSync;
  readonly db: D1Database;
  readonly env: AppEnv;
  readonly userId: string;
  readonly threadId: string;
  readonly cookieHeader: string;
  readonly csrfToken: string;
}

async function createTestHarness(overrides: Partial<AppEnv> = {}): Promise<TestHarness> {
  const { sqlite, db } = createSqliteD1Harness();
  sqlite.exec(SEED_SQL);

  const now = Date.now();
  const userId = "usr_hardening_1";
  const threadId = "thr_hardening_1";
  const rawSession = "session_token_hardening_test";
  const rawCsrf = "csrf_token_hardening_test";
  const sessionHash = await sha256Hex(rawSession);
  const csrfHash = await sha256Hex(rawCsrf);

  sqlite
    .prepare(`INSERT INTO users (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)`)
    .run(userId, "Hardening Tester", now, now);
  sqlite
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, csrf_hash, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(sessionHash, userId, csrfHash, now + 86_400_000, now);
  sqlite
    .prepare(
      `INSERT INTO threads (id, user_id, title, title_source, mode, last_activity_at, expires_at, created_at)
       VALUES (?, ?, 'Seeded thread', 'manual', 'guided_chat', ?, ?, ?)`,
    )
    .run(threadId, userId, now, now + 86_400_000, now);

  const env: AppEnv = {
    DB: db,
    APP_ORIGIN: BASE_URL,
    HOSTED_AI_BASE_URL: "https://api.sarvam.ai/v2",
    SARVAM_API_KEY: "hosted-test-key",
    ...overrides,
  };

  return {
    sqlite,
    db,
    env,
    userId,
    threadId,
    cookieHeader: `__Host-session=${rawSession}; __Host-csrf=${rawCsrf}`,
    csrfToken: rawCsrf,
  };
}

function makeTurnRequest(
  harness: TestHarness,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Request {
  return new Request(`${BASE_URL}/api/threads/${harness.threadId}/turn`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: BASE_URL,
      Cookie: harness.cookieHeader,
      "X-CSRF-Token": harness.csrfToken,
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

afterEach(() => {
  clearHostedModelsCache();
  vi.restoreAllMocks();
});

describe("workspace turn & model security hardening", () => {
  it("enforces daily_limit_inr atomically across concurrent hosted turns", async () => {
    const harness = await createTestHarness();
    harness.sqlite
      .prepare(`UPDATE app_settings SET value_json = '0.5' WHERE key = 'credits.daily_limit_inr'`)
      .run();

    let completionCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/chat/completions")) {
        completionCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 15));
        return new Response(
          JSON.stringify({
            model: "sarvam-105b",
            choices: [{ message: { content: "Atomic reply." }, finish_reason: "stop" }],
            usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        worker.fetch(makeTurnRequest(harness, { message: `concurrent-${idx}` }), harness.env),
      ),
    );

    const statuses = responses.map((res) => res.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 429)).toHaveLength(4);
    expect(completionCalls).toBe(1);

    const bal = harness.sqlite
      .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = ?`)
      .get(harness.userId) as { spent_inr: number; reserved_inr: number };
    expect(bal.spent_inr).toBeLessThanOrEqual(0.5);
    expect(bal.reserved_inr).toBe(0);
  });

  it("rejects oversized activeNodeContext and moderates valid activeNodeContext", async () => {
    const harness = await createTestHarness({
      MODERATION_BASE_URL: "https://moderation.example.com/v1",
      MODERATION_API_KEY: "mod-key",
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/moderations")) {
        const payload = JSON.parse(String(init?.body ?? "{}")) as { input?: string };
        const flagged = (payload.input ?? "").includes("FLAG_THIS_NODE");
        return new Response(
          JSON.stringify({
            results: [{ flagged, categories: flagged ? { harassment: true } : {} }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/chat/completions")) {
        const payload = JSON.parse(String(init?.body ?? "{}")) as {
          messages: Array<{ role: string; content: string }>;
        };
        const sys = payload.messages[0]?.content ?? "";
        expect(sys).not.toContain("\u0007");
        expect(sys).toContain("start: Clean Node");
        return new Response(
          JSON.stringify({
            model: "sarvam-105b",
            choices: [{ message: { content: "Safe reply." }, finish_reason: "stop" }],
            usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    // 1. Oversized activeNodeContext rejected with 400 before moderation or LLM calls.
    const oversizedRes = await worker.fetch(
      makeTurnRequest(harness, {
        message: "hello",
        activeNodeContext: "A".repeat(501),
      }),
      harness.env,
    );
    expect(oversizedRes.status).toBe(400);
    const oversizedBody = (await oversizedRes.json()) as { responseCode: string };
    expect(oversizedBody.responseCode).toBe("INVALID_ACTIVE_NODE_CONTEXT");
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2. Flagged activeNodeContext blocked by moderation with 400 INPUT_FLAGGED.
    const flaggedRes = await worker.fetch(
      makeTurnRequest(harness, {
        message: "innocent question",
        activeNodeContext: "node: FLAG_THIS_NODE",
      }),
      harness.env,
    );
    expect(flaggedRes.status).toBe(400);
    const flaggedBody = (await flaggedRes.json()) as { responseCode: string };
    expect(flaggedBody.responseCode).toBe("INPUT_FLAGGED");

    // 3. Valid activeNodeContext with control characters is sanitized and passes.
    const validRes = await worker.fetch(
      makeTurnRequest(harness, {
        message: "explain edge caching",
        activeNodeContext: "start:\u0007 Clean Node",
      }),
      harness.env,
    );
    expect(validRes.status).toBe(200);
  });

  it("prevents forced compaction on contextLength: 1 and bills compaction and title tokens", async () => {
    const harness = await createTestHarness();
    const now = Date.now();

    // Seed 4 short messages (3 tokens each).
    for (let i = 0; i < 4; i += 1) {
      harness.sqlite
        .prepare(
          `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(`msg_short_${i}`, harness.threadId, i % 2 === 0 ? "user" : "assistant", "short msg", 3, now - 10_000 + i);
    }

    let chatCallCount = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/chat/completions")) {
        chatCallCount += 1;
        return new Response(
          JSON.stringify({
            model: "sarvam-105b",
            choices: [{ message: { content: "Short reply." }, finish_reason: "stop" }],
            usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const shortRes = await worker.fetch(
      makeTurnRequest(harness, { message: "inert-ping", contextLength: 1 }),
      harness.env,
    );
    expect(shortRes.status).toBe(200);
    expect(chatCallCount).toBe(1);
    const compCount = harness.sqlite
      .prepare(`SELECT COUNT(*) AS cnt FROM compactions WHERE thread_id = ?`)
      .get(harness.threadId) as { cnt: number };
    expect(compCount.cnt).toBe(0);

    // Now test legitimate compaction + pending title generation billing.
    const harness2 = await createTestHarness();
    harness2.sqlite
      .prepare(`UPDATE threads SET title_source = 'pending' WHERE id = ?`)
      .run(harness2.threadId);
    for (let i = 0; i < 4; i += 1) {
      harness2.sqlite
        .prepare(
          `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(`msg_big_${i}`, harness2.threadId, i % 2 === 0 ? "user" : "assistant", "long content", 2_500, now - 10_000 + i);
    }

    let callIndex = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/chat/completions")) {
        callIndex += 1;
        if (callIndex === 1) {
          // Compaction call: 5,000 tokens
          return new Response(
            JSON.stringify({
              model: "sarvam-105b",
              choices: [{ message: { content: "Compaction summary." }, finish_reason: "stop" }],
              usage: { prompt_tokens: 4_500, completion_tokens: 500, total_tokens: 5_000 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (callIndex === 2) {
          // Main chat completion: 200 tokens
          return new Response(
            JSON.stringify({
              model: "sarvam-105b",
              choices: [{ message: { content: "Main reply." }, finish_reason: "stop" }],
              usage: { prompt_tokens: 150, completion_tokens: 50, total_tokens: 200 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        // Title generation call: 800 tokens
        return new Response(
          JSON.stringify({
            model: "sarvam-105b",
            choices: [{ message: { content: "Edge Caching Deep Dive" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 780, completion_tokens: 20, total_tokens: 800 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const compactRes = await worker.fetch(
      makeTurnRequest(harness2, { message: "summarize and continue", contextLength: 8_192 }),
      harness2.env,
    );
    expect(compactRes.status).toBe(200);
    expect(callIndex).toBe(3);

    // Total billed tokens = 5000 + 200 + 800 = 6000 => (6000 / 1000) * 0.05 = 0.3 INR
    const bal2 = harness2.sqlite
      .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = ?`)
      .get(harness2.userId) as { spent_inr: number; reserved_inr: number };
    expect(bal2.spent_inr).toBeCloseTo(0.3, 4);
    expect(bal2.reserved_inr).toBe(0);
  });

  it("settles incurred compaction tokens when main completion fails", async () => {
    const harness = await createTestHarness();
    const now = Date.now();
    for (let i = 0; i < 4; i += 1) {
      harness.sqlite
        .prepare(
          `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(`msg_fail_${i}`, harness.threadId, i % 2 === 0 ? "user" : "assistant", "long content", 2_500, now - 10_000 + i);
    }

    let callIndex = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/chat/completions")) {
        callIndex += 1;
        if (callIndex === 1) {
          return new Response(
            JSON.stringify({
              model: "sarvam-105b",
              choices: [{ message: { content: "Compaction summary." }, finish_reason: "stop" }],
              usage: { prompt_tokens: 3_500, completion_tokens: 500, total_tokens: 4_000 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("upstream error", { status: 500 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const res = await worker.fetch(
      makeTurnRequest(harness, { message: "trigger failure after compaction", contextLength: 8_192 }),
      harness.env,
    );
    expect(res.status).toBe(502);

    // 4000 compaction tokens => (4000 / 1000) * 0.05 = 0.2 INR
    const bal = harness.sqlite
      .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = ?`)
      .get(harness.userId) as { spent_inr: number; reserved_inr: number };
    expect(bal.spent_inr).toBeCloseTo(0.2, 4);
    expect(bal.reserved_inr).toBe(0);
  });

  it("gates includeProvisioned on BYOK and enforces hosted model allowlist before reservations or AI calls", async () => {
    const harness = await createTestHarness();
    const modelsPayload = {
      data: [
        { id: "sarvam-105b", type: "chat", access: "serverless", whitelisted: true, endpoints: ["/v2/chat/completions"] },
        { id: "sarvam-m", type: "chat", access: "serverless", whitelisted: true, endpoints: ["/v2/chat/completions"] },
        { id: "deepseekv4-pro", type: "chat", access: "provisioned", whitelisted: false, endpoints: ["/v2/chat/completions"] },
      ],
    };

    let completionCalls = 0;
    let modelsCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/models")) {
        modelsCalls += 1;
        return new Response(JSON.stringify(modelsPayload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/chat/completions")) {
        completionCalls += 1;
        return new Response(
          JSON.stringify({
            model: "deepseekv4-pro",
            choices: [{ message: { content: "BYOK reply." }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    // 1. Hosted GET /api/models?includeProvisioned=true hides provisioned models.
    const hostedModelsRes = await worker.fetch(
      new Request(`${BASE_URL}/api/models?includeProvisioned=true`, {
        method: "GET",
        headers: { Cookie: harness.cookieHeader },
      }),
      harness.env,
    );
    expect(hostedModelsRes.status).toBe(200);
    const hostedModelsBody = (await hostedModelsRes.json()) as {
      data: { source: string; models: Array<{ id: string }> };
    };
    expect(hostedModelsBody.data.source).toBe("hosted");
    expect(hostedModelsBody.data.models.map((m) => m.id)).toEqual(["sarvam-105b", "sarvam-m"]);

    // 2. BYOK GET /api/models?includeProvisioned=true includes provisioned models.
    const byokModelsRes = await worker.fetch(
      new Request(`${BASE_URL}/api/models?includeProvisioned=true`, {
        method: "GET",
        headers: { Cookie: harness.cookieHeader, "X-Sarvam-Key": "user-byok-key" },
      }),
      harness.env,
    );
    expect(byokModelsRes.status).toBe(200);
    const byokModelsBody = (await byokModelsRes.json()) as {
      data: { source: string; models: Array<{ id: string }> };
    };
    expect(byokModelsBody.data.source).toBe("byok_session");
    expect(byokModelsBody.data.models.map((m) => m.id)).toContain("deepseekv4-pro");

    // 3. Invalid model syntax rejected with 400 INVALID_MODEL.
    const badSyntaxRes = await worker.fetch(
      makeTurnRequest(harness, { message: "ping", model: "bad model ../x" }),
      harness.env,
    );
    expect(badSyntaxRes.status).toBe(400);
    expect(((await badSyntaxRes.json()) as { responseCode: string }).responseCode).toBe("INVALID_MODEL");

    // 4. Non-whitelisted model on hosted rejected with 403 MODEL_NOT_ALLOWED before reservation or /chat/completions.
    const disallowedRes = await worker.fetch(
      makeTurnRequest(harness, { message: "ping", model: "non-whitelisted-test-model-marker" }),
      harness.env,
    );
    expect(disallowedRes.status).toBe(403);
    expect(((await disallowedRes.json()) as { responseCode: string }).responseCode).toBe("MODEL_NOT_ALLOWED");
    expect(completionCalls).toBe(0);

    const provisionedHostedRes = await worker.fetch(
      makeTurnRequest(harness, { message: "ping", model: "deepseekv4-pro" }),
      harness.env,
    );
    expect(provisionedHostedRes.status).toBe(403);
    expect(completionCalls).toBe(0);

    const resCount = harness.sqlite
      .prepare(`SELECT COUNT(*) AS cnt FROM credit_reservations WHERE user_id = ?`)
      .get(harness.userId) as { cnt: number };
    expect(resCount.cnt).toBe(0);

    // 5. Explicit ai.hosted_allowed_models in app_settings is enforced without extra /models calls.
    harness.sqlite
      .prepare(
        `INSERT OR REPLACE INTO app_settings (key, value_json, updated_by, updated_at)
         VALUES ('ai.hosted_allowed_models', '["sarvam-m"]', 'admin', ?)`,
      )
      .run(Date.now());
    const modelsCallsBefore = modelsCalls;
    const blockedBySettingRes = await worker.fetch(
      makeTurnRequest(harness, { message: "ping", model: "sarvam-105b" }),
      harness.env,
    );
    expect(blockedBySettingRes.status).toBe(403);
    expect(modelsCalls).toBe(modelsCallsBefore);

    // 6. BYOK turn with provisioned model succeeds.
    const byokTurnRes = await worker.fetch(
      makeTurnRequest(
        harness,
        { message: "ping", model: "deepseekv4-pro" },
        { "X-Sarvam-Key": "user-byok-key" },
      ),
      harness.env,
    );
    expect(byokTurnRes.status).toBe(200);
    expect(completionCalls).toBe(1);
  });

  it("caches hosted serverless models across turns when ai.hosted_allowed_models is unset", async () => {
    const harness = await createTestHarness();
    let modelsCalls = 0;
    let completionCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/models")) {
        modelsCalls += 1;
        return new Response(
          JSON.stringify({
            data: [
              { id: "sarvam-105b", type: "chat", access: "serverless", whitelisted: true, endpoints: ["/v2/chat/completions"] },
              { id: "sarvam-m", type: "chat", access: "serverless", whitelisted: true, endpoints: ["/v2/chat/completions"] },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/chat/completions")) {
        completionCalls += 1;
        return new Response(
          JSON.stringify({
            model: "sarvam-m",
            choices: [{ message: { content: "Cached model reply." }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const firstTurn = await worker.fetch(
      makeTurnRequest(harness, { message: "first turn", model: "sarvam-m" }),
      harness.env,
    );
    expect(firstTurn.status).toBe(200);
    expect(modelsCalls).toBe(1);

    const secondTurn = await worker.fetch(
      makeTurnRequest(harness, { message: "second turn", model: "sarvam-m" }),
      harness.env,
    );
    expect(secondTurn.status).toBe(200);
    expect(modelsCalls).toBe(1);
    expect(completionCalls).toBe(2);
  });

  it("atomically guards credit_balances when reservation was already released before settlement or error cleanup", async () => {
    const harness = await createTestHarness();

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/chat/completions")) {
        // Simulate cron releasing the in-flight reservation while upstream is slow.
        harness.sqlite
          .prepare(`UPDATE credit_reservations SET status = 'released' WHERE user_id = ? AND status = 'reserved'`)
          .run(harness.userId);
        harness.sqlite
          .prepare(`UPDATE credit_balances SET reserved_inr = 0 WHERE user_id = ?`)
          .run(harness.userId);
        return new Response(
          JSON.stringify({
            model: "sarvam-105b",
            choices: [{ message: { content: "Late reply." }, finish_reason: "stop" }],
            usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const res = await worker.fetch(
      makeTurnRequest(harness, { message: "slow turn" }),
      harness.env,
    );
    expect(res.status).toBe(200);

    const bal = harness.sqlite
      .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = ?`)
      .get(harness.userId) as { spent_inr: number; reserved_inr: number };
    expect(bal.reserved_inr).toBe(0);
    expect(bal.spent_inr).toBe(0);

    const reservation = harness.sqlite
      .prepare(`SELECT status FROM credit_reservations WHERE user_id = ?`)
      .get(harness.userId) as { status: string };
    expect(reservation.status).toBe("released");
  });

  it("bills parallel title tokens on failed turn without mutating title and gates Prism on turn 1", async () => {
    const harness = await createTestHarness({
      PRISM_BASE_URL: "https://prism.example.com",
    });
    harness.sqlite
      .prepare(`UPDATE threads SET title = 'New learning thread', title_source = 'pending' WHERE id = ?`)
      .run(harness.threadId);

    let prismCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/systemone")) {
        prismCalls += 1;
        return new Response("unexpected prism call", { status: 500 });
      }
      if (url.endsWith("/chat/completions")) {
        const payload = JSON.parse(String(init?.body ?? "{}")) as { max_tokens?: number };
        if (payload.max_tokens === 256) {
          return new Response(
            JSON.stringify({
              model: "sarvam-105b",
              choices: [{ message: { content: "Failed Turn Title" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 700, completion_tokens: 300, total_tokens: 1_000 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("upstream error", { status: 500 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const res = await worker.fetch(
      makeTurnRequest(harness, { message: "first turn that fails" }),
      harness.env,
    );
    expect(res.status).toBe(502);
    expect(prismCalls).toBe(0);

    // 1000 title tokens => (1000 / 1000) * 0.05 = 0.05 INR settled (not released).
    const bal = harness.sqlite
      .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = ?`)
      .get(harness.userId) as { spent_inr: number; reserved_inr: number };
    expect(bal.spent_inr).toBeCloseTo(0.05, 4);
    expect(bal.reserved_inr).toBe(0);

    const threadRow = harness.sqlite
      .prepare(`SELECT title, title_source FROM threads WHERE id = ?`)
      .get(harness.threadId) as { title: string; title_source: string };
    expect(threadRow.title).toBe("New learning thread");
    expect(threadRow.title_source).toBe("pending");
  });

  it("bills Prism input_tokens and output_tokens on both failed and succeeded follow-up turns", async () => {
    const harness = await createTestHarness({
      PRISM_BASE_URL: "https://prism.example.com",
    });
    const now = Date.now();
    // Seed a completed first turn (user + assistant) so precheckCount >= 2 on a titled thread.
    harness.sqlite
      .prepare(
        `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
         VALUES (?, ?, 'user', 'prior question', 10, ?),
                (?, ?, 'assistant', 'prior answer', 10, ?)`,
      )
      .run("msg_prior_1", harness.threadId, now - 5_000, "msg_prior_2", harness.threadId, now - 4_000);

    // 1. Failed turn settles Prism input_tokens (1500) + output_tokens (500) = 2000 tokens => 0.1 INR.
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/systemone")) {
        return new Response(
          JSON.stringify({
            model: "sarvam-prism-v2",
            answers: {
              route: {
                choice: "on_topic",
                confidence: 0.9,
                probabilities: { on_topic: 0.9, detour: 0.05, clarify: 0.05 },
              },
              off_topic: { noul: 0.05 },
            },
            usage: { input_tokens: 1_500, output_tokens: 500 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/chat/completions")) {
        return new Response("upstream failure", { status: 500 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const failRes = await worker.fetch(
      makeTurnRequest(harness, { message: "follow-up that fails" }),
      harness.env,
    );
    expect(failRes.status).toBe(502);

    const balAfterFail = harness.sqlite
      .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = ?`)
      .get(harness.userId) as { spent_inr: number; reserved_inr: number };
    expect(balAfterFail.spent_inr).toBeCloseTo(0.1, 4);
    expect(balAfterFail.reserved_inr).toBe(0);

    // 2. Succeeded turn bills main (1000) + Prism input (600) + Prism output (400) = 2000 tokens => +0.1 INR (total 0.2 INR).
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/systemone")) {
        return new Response(
          JSON.stringify({
            model: "sarvam-prism-v2",
            answers: {
              route: {
                choice: "on_topic",
                confidence: 0.85,
                probabilities: { on_topic: 0.85, detour: 0.1, clarify: 0.05 },
              },
              off_topic: { noul: 0.1 },
            },
            usage: { input_tokens: 600, output_tokens: 400 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/chat/completions")) {
        return new Response(
          JSON.stringify({
            model: "sarvam-105b",
            choices: [{ message: { content: "Follow-up answer." }, finish_reason: "stop" }],
            usage: { prompt_tokens: 700, completion_tokens: 300, total_tokens: 1_000 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const okRes = await worker.fetch(
      makeTurnRequest(harness, { message: "follow-up that succeeds" }),
      harness.env,
    );
    expect(okRes.status).toBe(200);

    const balAfterOk = harness.sqlite
      .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = ?`)
      .get(harness.userId) as { spent_inr: number; reserved_inr: number };
    expect(balAfterOk.spent_inr).toBeCloseTo(0.2, 4);
    expect(balAfterOk.reserved_inr).toBe(0);
  });
});
