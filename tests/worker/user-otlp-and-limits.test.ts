import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseApiEnvelope, parseRecord, parseString } from "../../src/shared/runtime-guards.js";
import { encryptWithAad, sha256Hex } from "../../src/worker/crypto.js";
import type { AppEnv } from "../../src/worker/env.js";
import worker from "../../src/worker/index.js";
import { emitTurnTrace } from "../../src/worker/observability/emit-turn-trace.js";
import { streamChatCompletion } from "../../src/worker/providers/ai/openai-compat.js";
import { createSqliteD1Harness } from "./helpers/sqlite-d1.js";

const BASE_URL = "https://prismoar.example.com";
const ENC_KEY = btoa("0123456789abcdef0123456789abcdef");
const SEED_SQL = readFileSync(
  new URL("../../migrations/0002_seed_config.sql", import.meta.url),
  "utf8",
);

async function makeUser(
  sqlite: ReturnType<typeof createSqliteD1Harness>["sqlite"],
  userId: string,
  sessionRaw: string,
  csrfRaw: string,
  isAdmin = 0,
): Promise<{ readonly cookie: string; readonly csrf: string }> {
  const now = Date.now();
  sqlite
    .prepare(`INSERT INTO users (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)`)
    .run(userId, userId, now, now);
  sqlite
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, csrf_hash, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(await sha256Hex(sessionRaw), userId, await sha256Hex(csrfRaw), now + 86_400_000, now);
  if (isAdmin === 1) {
    sqlite
      .prepare(
        `INSERT INTO user_identities (provider, provider_user_id, user_id, created_at)
         VALUES ('github', ?, ?, ?)`,
      )
      .run(`adm_${userId}`, userId, now);
    sqlite
      .prepare(
        `INSERT INTO admin_allowlist (provider, provider_user_id, note, created_at)
         VALUES ('github', ?, 'test admin', ?)`,
      )
      .run(`adm_${userId}`, now);
  }
  return {
    cookie: `__Host-session=${sessionRaw}; __Host-csrf=${csrfRaw}`,
    csrf: csrfRaw,
  };
}

function makeCtx(): { readonly ctx: ExecutionContext; readonly flush: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
    passThroughOnException() {},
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

describe("user OTLP destination CRUD and tenant isolation", () => {
  it("supports single destination upsert, write-only auth preservation, admin isolation, and 404 delete", async () => {
    const { sqlite, db } = createSqliteD1Harness();
    sqlite.exec(SEED_SQL);
    const alice = await makeUser(sqlite, "usr_alice", "session_token_alice_12345", "csrf_token_alice_12345");
    const admin = await makeUser(sqlite, "usr_admin", "session_token_admin_12345", "csrf_token_admin_12345", 1);
    const env: AppEnv = { DB: db, APP_ORIGIN: BASE_URL, CREDENTIAL_ENCRYPTION_KEY: ENC_KEY };

    // Initially returns { destination: null } which passes strict parseApiEnvelope.
    const emptyRes = await worker.fetch(
      new Request(`${BASE_URL}/api/me/observability/destination`, {
        headers: { Cookie: alice.cookie },
      }),
      env,
      makeCtx().ctx,
    );
    expect(emptyRes.status).toBe(200);
    const emptyEnv = parseApiEnvelope(await emptyRes.json(), (v) => {
      const r = parseRecord(v);
      return r !== null && "destination" in r ? { destination: r["destination"] } : null;
    });
    expect(emptyEnv?.data?.destination).toBeNull();

    // Unsafe URL rejected.
    const ssrfRes = await worker.fetch(
      new Request(`${BASE_URL}/api/me/observability/destination`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Origin: BASE_URL,
          Cookie: alice.cookie,
          "X-CSRF-Token": alice.csrf,
        },
        body: JSON.stringify({
          name: "Bad",
          endpointUrl: "http://127.0.0.1/v1/traces",
        }),
      }),
      env,
      makeCtx().ctx,
    );
    expect(ssrfRes.status).toBe(400);

    // Save with write-only secret.
    const putRes = await worker.fetch(
      new Request(`${BASE_URL}/api/me/observability/destination`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Origin: BASE_URL,
          Cookie: alice.cookie,
          "X-CSRF-Token": alice.csrf,
        },
        body: JSON.stringify({
          name: "Alice Langfuse",
          endpointUrl: "https://cloud.langfuse.com/api/public/otel/v1/traces",
          authHeaderName: "Authorization",
          authorization: "Basic alice-secret-token",
          enabled: true,
        }),
      }),
      env,
      makeCtx().ctx,
    );
    expect(putRes.status).toBe(200);
    const putBody = (await putRes.json()) as { data: { hasAuth: boolean; name: string } };
    expect(putBody.data.hasAuth).toBe(true);
    expect(JSON.stringify(putBody)).not.toContain("alice-secret-token");

    // Re-save without authorization preserves existing secret.
    const updateRes = await worker.fetch(
      new Request(`${BASE_URL}/api/me/observability/destination`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Origin: BASE_URL,
          Cookie: alice.cookie,
          "X-CSRF-Token": alice.csrf,
        },
        body: JSON.stringify({
          name: "Alice Updated",
          endpointUrl: "https://cloud.langfuse.com/api/public/otel/v1/traces",
          enabled: false,
        }),
      }),
      env,
      makeCtx().ctx,
    );
    expect(updateRes.status).toBe(200);
    const updateBody = (await updateRes.json()) as { data: { hasAuth: boolean; enabled: boolean } };
    expect(updateBody.data.hasAuth).toBe(true);
    expect(updateBody.data.enabled).toBe(false);

    // Admin list never includes user-owned destination.
    const adminListRes = await worker.fetch(
      new Request(`${BASE_URL}/api/admin/observability/destinations`, {
        headers: { Cookie: admin.cookie },
      }),
      env,
      makeCtx().ctx,
    );
    expect(adminListRes.status).toBe(200);
    const adminBody = (await adminListRes.json()) as { data: Array<{ name: string }> };
    expect(adminBody.data).toHaveLength(0);

    // Delete succeeds once, then returns 404.
    const del1 = await worker.fetch(
      new Request(`${BASE_URL}/api/me/observability/destination`, {
        method: "DELETE",
        headers: { Origin: BASE_URL, Cookie: alice.cookie, "X-CSRF-Token": alice.csrf },
      }),
      env,
      makeCtx().ctx,
    );
    expect(del1.status).toBe(200);
    const del2 = await worker.fetch(
      new Request(`${BASE_URL}/api/me/observability/destination`, {
        method: "DELETE",
        headers: { Origin: BASE_URL, Cookie: alice.cookie, "X-CSRF-Token": alice.csrf },
      }),
      env,
      makeCtx().ctx,
    );
    expect(del2.status).toBe(404);
  });

  it("emits full GenAI trace (including system prompt) to platform by default, omits system prompt from user destination, and honors opt-out", async () => {
    const { sqlite, db } = createSqliteD1Harness();
    const now = Date.now();
    const adminEnc = await encryptWithAad("Bearer admin-key", ENC_KEY, "otlp.adm_1.authorization");
    const aliceEnc = await encryptWithAad(
      "Bearer alice-key",
      ENC_KEY,
      "otlp.user.usr_alice.authorization",
    );
    const bobEnc = await encryptWithAad(
      "Bearer bob-key",
      ENC_KEY,
      "otlp.user.usr_bob.authorization",
    );

    sqlite
      .prepare(`INSERT INTO users (id, display_name, created_at, updated_at) VALUES ('usr_alice', 'Alice', ?, ?), ('usr_bob', 'Bob', ?, ?)`)
      .run(now, now, now, now);
    sqlite
      .prepare(
        `INSERT INTO otlp_destinations (id, name, enabled, endpoint_url, auth_header_name, updated_at, created_at)
         VALUES ('adm_1', 'Admin', 1, 'https://admin-otlp.example.com/v1/traces', 'Authorization', ?, ?),
                ('otlp_user_usr_alice', 'Alice', 1, 'https://alice-otlp.example.com/v1/traces', 'Authorization', ?, ?),
                ('otlp_user_usr_bob', 'Bob', 1, 'https://bob-otlp.example.com/v1/traces', 'Authorization', ?, ?)`,
      )
      .run(now, now, now, now, now, now);
    sqlite
      .prepare(
        `INSERT INTO otlp_destination_owners (destination_id, owner_user_id, created_at)
         VALUES ('otlp_user_usr_alice', 'usr_alice', ?),
                ('otlp_user_usr_bob', 'usr_bob', ?)`,
      )
      .run(now, now);
    sqlite
      .prepare(
        `INSERT INTO encrypted_secrets (key, ciphertext, iv, key_version, last4, updated_at)
         VALUES ('otlp.adm_1.authorization', ?, ?, 'v1', 'key', ?),
                ('otlp.user.usr_alice.authorization', ?, ?, 'v1', 'key', ?),
                ('otlp.user.usr_bob.authorization', ?, ?, 'v1', 'key', ?)`,
      )
      .run(
        adminEnc.ciphertext,
        adminEnc.iv,
        now,
        aliceEnc.ciphertext,
        aliceEnc.iv,
        now,
        bobEnc.ciphertext,
        bobEnc.iv,
        now,
      );

    const payloadsByUrl = new Map<string, string>();
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      payloadsByUrl.set(url, String(init?.body ?? ""));
      return new Response("ok", { status: 200 });
    });

    await emitTurnTrace(
      db,
      { DB: db, CREDENTIAL_ENCRYPTION_KEY: ENC_KEY },
      {
        requestId: "req-trace-1",
        userId: "usr_alice",
        threadId: "thr_1",
        model: "glm5.3",
        credentialSource: "hosted",
        finishReason: "length",
        status: "ok",
        startedAtMs: now - 500,
        endedAtMs: now,
        promptTokens: 100,
        completionTokens: 200,
        totalTokens: 300,
        prismRoute: "diagnose",
        prismConfidence: 0.85,
        systemPrompt: "PROPRIETARY_SYSTEM_PROMPT_V1",
        userMessage: "Explain OTLP with Bearer secret_should_redact",
        assistantMessage: "An OTLP span tracks one operation.",
      },
      fetchMock,
    );

    expect([...payloadsByUrl.keys()].sort()).toEqual([
      "https://admin-otlp.example.com/v1/traces",
      "https://alice-otlp.example.com/v1/traces",
    ]);

    const adminBody = payloadsByUrl.get("https://admin-otlp.example.com/v1/traces") ?? "";
    expect(adminBody).toContain("gen_ai.request.model");
    expect(adminBody).toContain("gen_ai.operation.name");
    expect(adminBody).toContain("langfuse.observation.type");
    expect(adminBody).toContain("session.id");
    expect(adminBody).toContain("user.id");
    expect(adminBody).toContain("PROPRIETARY_SYSTEM_PROMPT_V1");
    expect(adminBody).toContain("Explain OTLP");
    expect(adminBody).toContain("An OTLP span tracks one operation.");
    expect(adminBody).not.toContain("secret_should_redact");

    const aliceBody = payloadsByUrl.get("https://alice-otlp.example.com/v1/traces") ?? "";
    expect(aliceBody).toContain("gen_ai.request.model");
    expect(aliceBody).toContain("gen_ai.input.messages");
    expect(aliceBody).toContain("gen_ai.output.messages");
    expect(aliceBody).toContain("langfuse.observation.input");
    expect(aliceBody).toContain("langfuse.observation.output");
    expect(aliceBody).toContain("Explain OTLP");
    expect(aliceBody).toContain("An OTLP span tracks one operation.");
    expect(aliceBody).not.toContain("PROPRIETARY_SYSTEM_PROMPT_V1");
    expect(aliceBody).not.toContain("secret_should_redact");

    // Opting out of platform content suppresses system prompt and chat text on platform only.
    sqlite
      .prepare(
        `INSERT INTO user_otlp_preferences (user_id, platform_otlp_opt_out, platform_fields_json, user_fields_json, updated_at)
         VALUES ('usr_alice', 0, '{"model":true,"tokens":true,"routing":true,"content":false}', '{"model":true,"tokens":true,"routing":true,"content":true}', ?)`,
      )
      .run(now);
    payloadsByUrl.clear();

    await emitTurnTrace(
      db,
      { DB: db, CREDENTIAL_ENCRYPTION_KEY: ENC_KEY },
      {
        requestId: "req-trace-1b",
        userId: "usr_alice",
        threadId: "thr_1",
        model: "glm5.3",
        credentialSource: "hosted",
        finishReason: "stop",
        status: "ok",
        startedAtMs: now - 500,
        endedAtMs: now,
        promptTokens: 50,
        completionTokens: 60,
        totalTokens: 110,
        prismRoute: "diagnose",
        prismConfidence: 0.85,
        systemPrompt: "PROPRIETARY_SYSTEM_PROMPT_V1",
        userMessage: "Secret user question",
        assistantMessage: "Secret assistant reply",
      },
      fetchMock,
    );

    const adminOptOutContentBody =
      payloadsByUrl.get("https://admin-otlp.example.com/v1/traces") ?? "";
    expect(adminOptOutContentBody).toContain("gen_ai.request.model");
    expect(adminOptOutContentBody).not.toContain("PROPRIETARY_SYSTEM_PROMPT_V1");
    expect(adminOptOutContentBody).not.toContain("Secret user question");
    expect(adminOptOutContentBody).not.toContain("Secret assistant reply");

    // Full platform opt-out suppresses admin destination while keeping Alice's custom export.
    sqlite
      .prepare(
        `UPDATE user_otlp_preferences
         SET platform_otlp_opt_out = 1,
             user_fields_json = '{"model":true,"tokens":false,"routing":false,"content":false}'
         WHERE user_id = 'usr_alice'`,
      )
      .run();
    payloadsByUrl.clear();

    await emitTurnTrace(
      db,
      { DB: db, CREDENTIAL_ENCRYPTION_KEY: ENC_KEY },
      {
        requestId: "req-trace-2",
        userId: "usr_alice",
        threadId: "thr_1",
        model: "glm5.3",
        credentialSource: "hosted",
        finishReason: "stop",
        status: "ok",
        startedAtMs: now - 500,
        endedAtMs: now,
        promptTokens: 50,
        completionTokens: 60,
        totalTokens: 110,
        prismRoute: "guided_chat",
        prismConfidence: 0.72,
        systemPrompt: "PROPRIETARY_SYSTEM_PROMPT_V1",
        userMessage: "Private question",
        assistantMessage: "Private answer",
      },
      fetchMock,
    );

    expect([...payloadsByUrl.keys()]).toEqual(["https://alice-otlp.example.com/v1/traces"]);
    const filteredAliceBody = payloadsByUrl.get("https://alice-otlp.example.com/v1/traces") ?? "";
    expect(filteredAliceBody).toContain("gen_ai.request.model");
    expect(filteredAliceBody).not.toContain("gen_ai.usage.input_tokens");
    expect(filteredAliceBody).not.toContain("prismoar.prism.route");
    expect(filteredAliceBody).not.toContain("Private question");
  });

  it("auto-prefixes Basic for bare Langfuse keys and supports standalone /api/me/observability/preferences", async () => {
    const { sqlite, db } = createSqliteD1Harness();
    sqlite.exec(SEED_SQL);
    const alice = await makeUser(sqlite, "usr_alice2", "session_token_alice2_12345", "csrf_token_alice2_12345");
    const env: AppEnv = { DB: db, APP_ORIGIN: BASE_URL, CREDENTIAL_ENCRYPTION_KEY: ENC_KEY };

    // Opt out of platform OTLP even without a custom destination configured.
    const prefRes = await worker.fetch(
      new Request(`${BASE_URL}/api/me/observability/preferences`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Origin: BASE_URL,
          Cookie: alice.cookie,
          "X-CSRF-Token": alice.csrf,
        },
        body: JSON.stringify({
          platformOptOut: true,
          platformFields: { model: true, tokens: false, routing: false, content: false },
          userFields: { model: true, tokens: true, routing: true, content: true },
        }),
      }),
      env,
      makeCtx().ctx,
    );
    expect(prefRes.status).toBe(200);
    const prefBody = (await prefRes.json()) as {
      data: {
        platformOptOut: boolean;
        platformFields: { tokens: boolean };
        userFields: { content: boolean };
      };
    };
    expect(prefBody.data.platformOptOut).toBe(true);
    expect(prefBody.data.platformFields.tokens).toBe(false);
    expect(prefBody.data.userFields.content).toBe(true);

    // Save bare Langfuse key -> auto-prefixed with "Basic ".
    const putRes = await worker.fetch(
      new Request(`${BASE_URL}/api/me/observability/destination`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Origin: BASE_URL,
          Cookie: alice.cookie,
          "X-CSRF-Token": alice.csrf,
        },
        body: JSON.stringify({
          name: "Alice Langfuse",
          endpointUrl: "https://hipaa.cloud.langfuse.com/api/public/otel/v1/traces",
          authHeaderName: "Authorization",
          authorization: "cGstbGYtMTIzOnNrLWxmLTQ1Ng==",
          enabled: true,
        }),
      }),
      env,
      makeCtx().ctx,
    );
    expect(putRes.status).toBe(200);
    const putBody = (await putRes.json()) as { data: { authSchemeNormalized?: boolean } };
    expect(putBody.data.authSchemeNormalized).toBe(true);

    let sentAuth = "";
    let sentBody = "";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const headers = new Headers(init?.headers);
      sentAuth = headers.get("Authorization") ?? "";
      sentBody = String(init?.body ?? "");
      return new Response("ok", { status: 200 });
    });

    const testRes = await worker.fetch(
      new Request(`${BASE_URL}/api/me/observability/destination/test`, {
        method: "POST",
        headers: { Origin: BASE_URL, Cookie: alice.cookie, "X-CSRF-Token": alice.csrf },
      }),
      env,
      makeCtx().ctx,
    );
    expect(testRes.status).toBe(200);
    expect(sentAuth).toBe("Basic cGstbGYtMTIzOnNrLWxmLTQ1Ng==");
    expect(sentBody).toContain("prismoar.probe");
    expect(sentBody).toContain("prismoar.test");
    fetchSpy.mockRestore();
  });
});

describe("GLM 5.3 max_tokens, reasoning_effort retry, and finish_reason handling", () => {
  it("sends max_tokens 16384 for glm5.3, retries once without reasoning_effort on 400, and keeps partial content on length", async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      seenBodies.push(parsed);
      if (seenBodies.length === 1) {
        return new Response(
          JSON.stringify({ error: { message: "Unsupported reasoning_effort parameter" } }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      const sse = [
        'data: {"model":"glm5.3","choices":[{"delta":{"content":"Partial answer"}}]}',
        'data: {"model":"glm5.3","choices":[{"delta":{},"finish_reason":"length"}]}',
        "data: [DONE]",
        "",
      ].join("\n\n");
      return new Response(sse, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    });

    const result = await streamChatCompletion(
      { baseUrl: "https://api.sarvam.ai/v2", apiKey: "k" },
      {
        model: "glm5.3",
        contextLength: 1_048_576,
        reasoningEffort: "max",
        messages: [{ role: "user", content: "Explain WAL" }],
      },
      () => {},
      fetchMock,
    );

    expect(seenBodies[0]?.["max_tokens"]).toBe(16_384);
    expect(seenBodies[0]?.["reasoning_effort"]).toBe("max");
    expect(seenBodies[1]?.["reasoning_effort"]).toBeUndefined();
    expect(result.content).toBe("Partial answer");
    expect(result.finishReason).toBe("length");
  });

  it("rejects attachmentContext over 64000 chars and emits finishReason in SSE done event", async () => {
    const { sqlite, db } = createSqliteD1Harness();
    sqlite.exec(SEED_SQL);
    const alice = await makeUser(sqlite, "usr_doc", "session_token_doc_1234567", "csrf_token_doc_1234567");
    const now = Date.now();
    sqlite
      .prepare(
        `INSERT INTO threads (id, user_id, title, title_source, mode, last_activity_at, expires_at, created_at)
         VALUES ('thr_doc_1', 'usr_doc', 'Doc Study', 'manual', 'guided_chat', ?, ?, ?)`,
      )
      .run(now, now + 86_400_000, now);
    sqlite
      .prepare(
        `INSERT INTO user_preferences (user_id, moderation_opt_out, updated_at) VALUES ('usr_doc', 1, ?)`,
      )
      .run(now);
    sqlite
      .prepare(
        `INSERT OR REPLACE INTO app_settings (key, value_json, updated_at)
         VALUES ('credits.daily_limit_inr', '25', ?),
                ('credits.expires_at', '"2099-01-01T00:00:00Z"', ?)`,
      )
      .run(now, now);

    const env: AppEnv = {
      DB: db,
      APP_ORIGIN: BASE_URL,
      HOSTED_AI_BASE_URL: "https://api.sarvam.ai/v2",
      SARVAM_API_KEY: "hosted-key",
    };

    const oversizedRes = await worker.fetch(
      new Request(`${BASE_URL}/api/threads/thr_doc_1/turn`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          Origin: BASE_URL,
          Cookie: alice.cookie,
          "X-CSRF-Token": alice.csrf,
        },
        body: JSON.stringify({
          message: "Summarize",
          model: "sarvam-105b",
          attachmentContext: "x".repeat(64_001),
          stream: true,
        }),
      }),
      env,
      makeCtx().ctx,
    );
    expect(oversizedRes.status).toBe(400);
    expect(parseString(((await oversizedRes.json()) as { responseCode?: unknown }).responseCode)).toBe(
      "INVALID_ATTACHMENT_CONTEXT",
    );

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        'data: {"model":"sarvam-105b","choices":[{"delta":{"content":"Cut off"}}]}\n\ndata: {"model":"sarvam-105b","choices":[{"delta":{},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      ),
    );
    const { ctx, flush } = makeCtx();
    const okRes = await worker.fetch(
      new Request(`${BASE_URL}/api/threads/thr_doc_1/turn`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          Origin: BASE_URL,
          Cookie: alice.cookie,
          "X-CSRF-Token": alice.csrf,
        },
        body: JSON.stringify({
          message: "Summarize",
          model: "sarvam-105b",
          attachmentContext: "Section 1: Important study note.",
          stream: true,
        }),
      }),
      env,
      ctx,
    );
    const text = await okRes.text();
    await flush();
    expect(okRes.status).toBe(200);
    expect(text).toContain('"finishReason":"length"');
    expect(text).toContain('"contentText":"Cut off"');
  });
});
