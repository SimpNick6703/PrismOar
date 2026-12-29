import { afterEach, describe, expect, it, vi } from "vitest";
import { encryptWithAad, sha256Hex } from "../../src/worker/crypto.js";
import type { AppEnv } from "../../src/worker/env.js";
import worker from "../../src/worker/index.js";
import { createSqliteD1Harness, type SqliteD1Harness } from "./helpers/sqlite-d1.js";

const BASE_URL = "https://prismoar.example.com";
const TEST_ENC_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

function seedCreditPolicy(
  harness: SqliteD1Harness,
  dailyLimitInr: number,
  expiresAtIso: string,
): void {
  const now = Date.now();
  harness.sqlite
    .prepare(
      `INSERT INTO app_settings (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    )
    .run("credits.daily_limit_inr", JSON.stringify(dailyLimitInr), now);
  harness.sqlite
    .prepare(
      `INSERT INTO app_settings (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    )
    .run("credits.expires_at", JSON.stringify(expiresAtIso), now);
}

async function seedAuthedEnv(overrides: Partial<AppEnv> = {}) {
  const harness = createSqliteD1Harness();
  const now = Date.now();
  const rawSession = "tts_test_session_token";
  const rawCsrf = "tts_test_csrf_token";
  const sessionHash = await sha256Hex(rawSession);
  const csrfHash = await sha256Hex(rawCsrf);

  harness.sqlite
    .prepare(`INSERT INTO users (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)`)
    .run("usr_tts_1", "TTS User", now, now);
  harness.sqlite
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, csrf_hash, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(sessionHash, "usr_tts_1", csrfHash, now + 86_400_000, now);
  seedCreditPolicy(harness, 100, new Date(now + 86_400_000).toISOString());

  const env: AppEnv = {
    DB: harness.db,
    APP_ORIGIN: BASE_URL,
    HOSTED_AI_BASE_URL: "https://api.sarvam.ai/v2",
    SARVAM_API_KEY: "hosted-tts-key",
    ...overrides,
  };

  return {
    harness,
    env,
    headers: {
      "Content-Type": "application/json",
      Origin: BASE_URL,
      Cookie: `__Host-session=${rawSession}; __Host-csrf=${rawCsrf}`,
      "X-CSRF-Token": rawCsrf,
    },
  };
}

describe("POST /api/tts", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rejects unauthenticated requests with 401 and missing CSRF with 403", async () => {
    const { harness, env } = await seedAuthedEnv();
    try {
      const unauthed = await worker.fetch(
        new Request(`${BASE_URL}/api/tts`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "Hello" }),
        }),
        env,
      );
      expect(unauthed.status).toBe(401);

      const sessionHash = await sha256Hex("tts_test_session_token");
      expect(sessionHash.length).toBeGreaterThan(0);
      const noCsrf = await worker.fetch(
        new Request(`${BASE_URL}/api/tts`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: BASE_URL,
            Cookie: "__Host-session=tts_test_session_token; __Host-csrf=tts_test_csrf_token",
          },
          body: JSON.stringify({ text: "Hello" }),
        }),
        env,
      );
      expect(noCsrf.status).toBe(403);
    } finally {
      harness.close();
    }
  });

  it("validates text bounds and returns 503 when no Sarvam key is configured", async () => {
    const { harness, env, headers } = await seedAuthedEnv({ SARVAM_API_KEY: "" });
    try {
      const emptyText = await worker.fetch(
        new Request(`${BASE_URL}/api/tts`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "   " }),
        }),
        env,
      );
      expect(emptyText.status).toBe(400);

      const tooLong = await worker.fetch(
        new Request(`${BASE_URL}/api/tts`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "a".repeat(2001) }),
        }),
        env,
      );
      expect(tooLong.status).toBe(400);

      const unconfigured = await worker.fetch(
        new Request(`${BASE_URL}/api/tts`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Hello world" }),
        }),
        env,
      );
      expect(unconfigured.status).toBe(503);
    } finally {
      harness.close();
    }
  });

  it("streams validated audio from Sarvam root endpoint with api-subscription-key and BYOK override", async () => {
    const { harness, env, headers } = await seedAuthedEnv();
    let seenUrl = "";
    let seenApiKeyHeader = "";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      seenUrl = String(input);
      seenApiKeyHeader = new Headers(init?.headers).get("api-subscription-key") ?? "";
      const mp3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0x03]);
      return new Response(
        JSON.stringify({ audios: [Buffer.from(mp3Bytes).toString("base64")] }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    });

    try {
      const res = await worker.fetch(
        new Request(`${BASE_URL}/api/tts`, {
          method: "POST",
          headers: { ...headers, "X-Sarvam-Key": "byok-session-tts-key" },
          body: JSON.stringify({ text: "Walk through step one.", language: "en-IN" }),
        }),
        env,
      );
      expect(res.status).toBe(200);
      expect(seenUrl).toBe("https://api.sarvam.ai/text-to-speech");
      expect(seenApiKeyHeader).toBe("byok-session-tts-key");
      expect(res.headers.get("Content-Type")).toBe("audio/mpeg");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Content-Security-Policy")).toContain("media-src 'self' blob:");
      const body = new Uint8Array(await res.arrayBuffer());
      expect(Array.from(body)).toEqual([0x49, 0x44, 0x33, 0x03]);
    } finally {
      harness.close();
    }
  });

  it("returns sanitized 502 error envelope and releases hosted credit reservation when upstream TTS fails", async () => {
    const { harness, env, headers } = await seedAuthedEnv();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("upstream secret hosted-tts-key boom", { status: 500 }),
    );
    try {
      const res = await worker.fetch(
        new Request(`${BASE_URL}/api/tts`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Speak this" }),
        }),
        env,
      );
      expect(res.status).toBe(502);
      const raw = await res.text();
      expect(raw).not.toContain("hosted-tts-key");
      expect(raw).toContain("TTS_UPSTREAM_FAILED");

      const bal = harness.sqlite
        .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = ?`)
        .get("usr_tts_1") as { spent_inr: number; reserved_inr: number } | undefined;
      expect(bal?.spent_inr).toBe(0);
      expect(bal?.reserved_inr).toBe(0);

      const resRow = harness.sqlite
        .prepare(`SELECT status FROM credit_reservations WHERE user_id = ?`)
        .get("usr_tts_1") as { status: string } | undefined;
      expect(resRow?.status).toBe("released");
    } finally {
      harness.close();
    }
  });

  it("blocks hosted TTS with 402/429 and zero upstream calls when credits are disabled, expired, or exhausted", async () => {
    const { harness, env, headers } = await seedAuthedEnv();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      // 1. Disabled credits (daily_limit_inr = 0) -> 402 HOSTED_CREDITS_DISABLED
      seedCreditPolicy(harness, 0, new Date(Date.now() + 86_400_000).toISOString());
      const disabledRes = await worker.fetch(
        new Request(`${BASE_URL}/api/tts`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Hello disabled" }),
        }),
        env,
      );
      expect(disabledRes.status).toBe(402);
      const disabledJson = (await disabledRes.json()) as { responseCode: string };
      expect(disabledJson.responseCode).toBe("HOSTED_CREDITS_DISABLED");

      // 2. Expired credits -> 402 HOSTED_CREDITS_EXPIRED
      seedCreditPolicy(harness, 50, "2020-01-01T00:00:00Z");
      const expiredRes = await worker.fetch(
        new Request(`${BASE_URL}/api/tts`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Hello expired" }),
        }),
        env,
      );
      expect(expiredRes.status).toBe(402);
      const expiredJson = (await expiredRes.json()) as { responseCode: string };
      expect(expiredJson.responseCode).toBe("HOSTED_CREDITS_EXPIRED");

      // 3. Exhausted daily limit -> 429 DAILY_CREDIT_LIMIT_REACHED
      const now = Date.now();
      seedCreditPolicy(harness, 10, new Date(now + 86_400_000).toISOString());
      const usageDate = new Date(now).toISOString().slice(0, 10);
      harness.sqlite
        .prepare(
          `INSERT INTO credit_balances (user_id, usage_date, spent_inr, reserved_inr, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run("usr_tts_1", usageDate, 10, 0, now);

      const exhaustedRes = await worker.fetch(
        new Request(`${BASE_URL}/api/tts`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Hello exhausted" }),
        }),
        env,
      );
      expect(exhaustedRes.status).toBe(429);
      const exhaustedJson = (await exhaustedRes.json()) as { responseCode: string };
      expect(exhaustedJson.responseCode).toBe("DAILY_CREDIT_LIMIT_REACHED");

      const exhaustedBal = harness.sqlite
        .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = ?`)
        .get("usr_tts_1") as { spent_inr: number; reserved_inr: number };
      expect(exhaustedBal.spent_inr).toBe(10);
      expect(exhaustedBal.reserved_inr).toBe(0);
      const orphanReservations = harness.sqlite
        .prepare(`SELECT COUNT(*) AS cnt FROM credit_reservations WHERE user_id = ?`)
        .get("usr_tts_1") as { cnt: number };
      expect(orphanReservations.cnt).toBe(0);

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      harness.close();
    }
  });

  it("reserves and settles hosted INR spend on success and exempts BYOK (session and saved) from credit limits", async () => {
    const { harness, env, headers } = await seedAuthedEnv({
      CREDENTIAL_ENCRYPTION_KEY: TEST_ENC_KEY,
    });
    const mp3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0x03]);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      return new Response(
        JSON.stringify({ audios: [Buffer.from(mp3Bytes).toString("base64")] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    try {
      // Active hosted call reserves and settles spend.
      const hostedRes = await worker.fetch(
        new Request(`${BASE_URL}/api/tts`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Settle hosted speech synthesis." }),
        }),
        env,
      );
      expect(hostedRes.status).toBe(200);

      const balAfterHosted = harness.sqlite
        .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = ?`)
        .get("usr_tts_1") as { spent_inr: number; reserved_inr: number } | undefined;
      expect(balAfterHosted?.spent_inr).toBeGreaterThan(0);
      expect(balAfterHosted?.reserved_inr).toBe(0);

      const settledRow = harness.sqlite
        .prepare(`SELECT status, actual_inr FROM credit_reservations WHERE user_id = ?`)
        .get("usr_tts_1") as { status: string; actual_inr: number } | undefined;
      expect(settledRow?.status).toBe("settled");
      expect(settledRow?.actual_inr).toBeGreaterThan(0);

      // Disable hosted credits and verify session BYOK + saved encrypted BYOK remain exempt.
      const spentBeforeByok = balAfterHosted?.spent_inr ?? 0;
      seedCreditPolicy(harness, 0, "2020-01-01T00:00:00Z");

      const byokSessionRes = await worker.fetch(
        new Request(`${BASE_URL}/api/tts`, {
          method: "POST",
          headers: { ...headers, "X-Sarvam-Key": "byok-session-override" },
          body: JSON.stringify({ text: "Session BYOK speech" }),
        }),
        env,
      );
      expect(byokSessionRes.status).toBe(200);

      const encrypted = await encryptWithAad("byok-saved-key-1234", TEST_ENC_KEY, "usr_tts_1");
      const now = Date.now();
      harness.sqlite
        .prepare(
          `INSERT INTO byok_credentials (user_id, ciphertext, iv, key_version, plan_tier, max_output_tokens, preferred_model, expires_at, updated_at)
           VALUES (?, ?, ?, 'v1', 'payg', 4096, 'sarvam-105b', ?, ?)`,
        )
        .run("usr_tts_1", encrypted.ciphertext, encrypted.iv, now + 86_400_000, now);

      const byokSavedRes = await worker.fetch(
        new Request(`${BASE_URL}/api/tts`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Saved BYOK speech" }),
        }),
        env,
      );
      expect(byokSavedRes.status).toBe(200);

      const balAfterByok = harness.sqlite
        .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = ?`)
        .get("usr_tts_1") as { spent_inr: number; reserved_inr: number } | undefined;
      expect(balAfterByok?.spent_inr).toBe(spentBeforeByok);
      expect(balAfterByok?.reserved_inr).toBe(0);
    } finally {
      harness.close();
    }
  });

  it("returns HTTP 400 on unsupported TTS language, invalid voice/model, or out-of-range pace", async () => {
    const { harness, env, headers } = await seedAuthedEnv();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const cases: Array<{ readonly body: Record<string, unknown>; readonly expectedCode: string }> = [
        { body: { text: "Hello", language: "as-IN" }, expectedCode: "INVALID_TTS_LANGUAGE" },
        { body: { text: "Hello", language: "xx-ZZ" }, expectedCode: "INVALID_TTS_LANGUAGE" },
        { body: { text: "Hello", language: "" }, expectedCode: "INVALID_TTS_LANGUAGE" },
        { body: { text: "Hello", voice: "bad voice!" }, expectedCode: "INVALID_TTS_VOICE" },
        { body: { text: "Hello", voice: "" }, expectedCode: "INVALID_TTS_VOICE" },
        { body: { text: "Hello", model: "bad model$" }, expectedCode: "INVALID_TTS_MODEL" },
        { body: { text: "Hello", pace: 0.4 }, expectedCode: "INVALID_TTS_PACE" },
        { body: { text: "Hello", pace: 2.5 }, expectedCode: "INVALID_TTS_PACE" },
        { body: { text: "Hello", pace: "fast" }, expectedCode: "INVALID_TTS_PACE" },
      ];

      for (const testCase of cases) {
        const res = await worker.fetch(
          new Request(`${BASE_URL}/api/tts`, {
            method: "POST",
            headers,
            body: JSON.stringify(testCase.body),
          }),
          env,
        );
        expect(res.status).toBe(400);
        const json = (await res.json()) as { responseCode: string };
        expect(json.responseCode).toBe(testCase.expectedCode);
      }

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      harness.close();
    }
  });

  it("executes 4 D1 RPCs on hosted POST /api/tts (0 credential/policy reads with X-Sarvam-Key) and rolls back reserved_inr atomically on forced batch failure", async () => {
    const { harness, env, headers } = await seedAuthedEnv();
    let d1RpcCount = 0;
    const executedSql: string[] = [];
    const rawStmtMap = new WeakMap<D1PreparedStatement, { raw: D1PreparedStatement; sql: string }>();
    const wrapStmt = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => {
      const wrapped: D1PreparedStatement = {
        bind(...values: unknown[]): D1PreparedStatement {
          return wrapStmt(stmt.bind(...values), sql);
        },
        async first<T = unknown>(colName?: string): Promise<T | null> {
          d1RpcCount += 1;
          executedSql.push(sql);
          return colName !== undefined ? stmt.first<T>(colName) : stmt.first<T>();
        },
        async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
          d1RpcCount += 1;
          executedSql.push(sql);
          return stmt.run<T>();
        },
        async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
          d1RpcCount += 1;
          executedSql.push(sql);
          return stmt.all<T>();
        },
        raw: (async (options?: { columnNames?: boolean }): Promise<unknown[]> => {
          d1RpcCount += 1;
          executedSql.push(sql);
          return options?.columnNames
            ? stmt.raw({ columnNames: true })
            : stmt.raw({ columnNames: false });
        }) as D1PreparedStatement["raw"],
      };
      rawStmtMap.set(wrapped, { raw: stmt, sql });
      return wrapped;
    };

    const countingDb: D1Database = {
      prepare(query: string): D1PreparedStatement {
        return wrapStmt(harness.db.prepare(query), query);
      },
      async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
        d1RpcCount += 1;
        return harness.db.batch<T>(
          statements.map((s) => {
            const entry = rawStmtMap.get(s);
            if (entry !== undefined) {
              executedSql.push(entry.sql);
              return entry.raw;
            }
            return s;
          }),
        );
      },
      async exec(query: string): Promise<D1ExecResult> {
        d1RpcCount += 1;
        executedSql.push(query);
        return harness.db.exec(query);
      },
      withSession(): D1DatabaseSession {
        return harness.db.withSession();
      },
      async dump(): Promise<ArrayBuffer> {
        return harness.db.dump();
      },
    };

    const countingEnv: AppEnv = {
      ...env,
      DB: countingDb,
      CREDENTIAL_ENCRYPTION_KEY: TEST_ENC_KEY,
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      const mp3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0x03]);
      return new Response(
        JSON.stringify({ audios: [Buffer.from(mp3Bytes).toString("base64")] }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    });

    try {
      d1RpcCount = 0;
      executedSql.length = 0;
      const okRes = await worker.fetch(
        new Request(`${BASE_URL}/api/tts`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Speak this with hosted credits.", language: "en-IN" }),
        }),
        countingEnv,
      );
      expect(okRes.status).toBe(200);
      // 1 session + 1 preflight batch (byok_credentials + app_settings) + 1 reservation batch + 1 settle batch
      expect(d1RpcCount).toBe(4);
      expect(executedSql.some((sql) => /\bchanges\s*\(\s*\)/i.test(sql))).toBe(false);

      // Session BYOK via X-Sarvam-Key skips credential and credit policy D1 reads completely.
      d1RpcCount = 0;
      executedSql.length = 0;
      const byokRes = await worker.fetch(
        new Request(`${BASE_URL}/api/tts`, {
          method: "POST",
          headers: { ...headers, "X-Sarvam-Key": "byok-session-key-001" },
          body: JSON.stringify({ text: "Speak with BYOK key.", language: "en-IN" }),
        }),
        countingEnv,
      );
      expect(byokRes.status).toBe(200);
      expect(d1RpcCount).toBe(1);
      expect(executedSql.some((sql) => sql.includes("byok_credentials"))).toBe(false);
      expect(executedSql.some((sql) => sql.includes("app_settings"))).toBe(false);

      // Corrupted saved BYOK ciphertext falls back to hosted SARVAM_API_KEY and enforces hosted credits.
      const now = Date.now();
      harness.sqlite
        .prepare(
          `INSERT INTO byok_credentials (user_id, ciphertext, iv, key_version, plan_tier, max_output_tokens, preferred_model, expires_at, updated_at)
           VALUES (?, ?, ?, 'v1', 'payg', 4096, 'sarvam-105b', ?, ?)`,
        )
        .run("usr_tts_1", "invalid-ciphertext", "invalid-iv", now + 86_400_000, now);
      d1RpcCount = 0;
      const fallbackRes = await worker.fetch(
        new Request(`${BASE_URL}/api/tts`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Fallback to hosted.", language: "en-IN" }),
        }),
        countingEnv,
      );
      expect(fallbackRes.status).toBe(200);
      expect(d1RpcCount).toBe(4);
      harness.sqlite.prepare(`DELETE FROM byok_credentials WHERE user_id = ?`).run("usr_tts_1");

      // Force failure on credit_reservations INSERT and verify zero reserved_inr leak.
      harness.sqlite.exec(`
        CREATE TRIGGER fail_tts_credit_reservation
        BEFORE INSERT ON credit_reservations
        BEGIN
          SELECT RAISE(ABORT, 'forced tts reservation failure');
        END;
      `);

      const balBefore = harness.sqlite
        .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = ?`)
        .get("usr_tts_1") as { spent_inr: number; reserved_inr: number };

      const failRes = await worker.fetch(
        new Request(`${BASE_URL}/api/tts`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Should roll back cleanly.", language: "en-IN" }),
        }),
        countingEnv,
      );
      expect(failRes.status).toBe(500);

      const balAfter = harness.sqlite
        .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = ?`)
        .get("usr_tts_1") as { spent_inr: number; reserved_inr: number };
      expect(balAfter.reserved_inr).toBe(balBefore.reserved_inr);
      expect(balAfter.spent_inr).toBe(balBefore.spent_inr);
    } finally {
      harness.close();
    }
  });

  it("returns 200 audio without releasing reservation when credit settlement throws after synthesis", async () => {
    const { harness, env, headers } = await seedAuthedEnv();
    const mp3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0x03]);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      return new Response(
        JSON.stringify({ audios: [Buffer.from(mp3Bytes).toString("base64")] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    try {
      harness.sqlite.exec(`
        CREATE TRIGGER fail_tts_credit_settle
        BEFORE UPDATE ON credit_reservations
        WHEN NEW.status = 'settled'
        BEGIN
          SELECT RAISE(ABORT, 'forced tts settlement failure');
        END;
      `);

      const pendingLogs: Array<Promise<unknown>> = [];
      const mockCtx = {
        waitUntil(promise: Promise<unknown>): void {
          pendingLogs.push(promise);
        },
        passThroughOnException(): void {},
        props: {},
      } as ExecutionContext;

      const res = await worker.fetch(
        new Request(`${BASE_URL}/api/tts`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Speak despite transient D1 settlement error.", language: "en-IN" }),
        }),
        env,
        mockCtx,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("audio/mpeg");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const body = new Uint8Array(await res.arrayBuffer());
      expect(Array.from(body)).toEqual([0x49, 0x44, 0x33, 0x03]);

      await Promise.all(pendingLogs);

      const resRow = harness.sqlite
        .prepare(`SELECT status FROM credit_reservations WHERE user_id = ?`)
        .get("usr_tts_1") as { status: string } | undefined;
      expect(resRow?.status).toBe("reserved");

      const bal = harness.sqlite
        .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = ?`)
        .get("usr_tts_1") as { spent_inr: number; reserved_inr: number } | undefined;
      expect(bal?.reserved_inr).toBeGreaterThan(0);
      expect(bal?.spent_inr).toBe(0);

      const logRow = harness.sqlite
        .prepare(`SELECT debug_json FROM request_logs WHERE status_code = 200 ORDER BY created_at DESC LIMIT 1`)
        .get() as { debug_json: string | null } | undefined;
      expect(logRow?.debug_json).toBeTruthy();
      expect(logRow?.debug_json ?? "").not.toContain("hosted-tts-key");
      expect(logRow?.debug_json ?? "").not.toContain("forced tts settlement failure");
      const debugObj = JSON.parse(logRow?.debug_json ?? "{}") as Record<string, unknown>;
      expect(debugObj["stage"]).toBe("tts_credit_settle");
      expect(typeof debugObj["errorName"]).toBe("string");
    } finally {
      harness.close();
    }
  });
});
