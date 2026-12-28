import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiEnvelope } from "../../src/shared/api-envelope.js";
import { sha256Hex } from "../../src/worker/crypto.js";
import worker from "../../src/worker/index.js";
import { getCreditPolicy } from "../../src/worker/settings-store.js";
import { createSqliteD1Harness } from "./helpers/sqlite-d1.js";

const SEED_SQL = readFileSync(new URL("../../migrations/0002_seed_config.sql", import.meta.url), "utf8");

interface MockTurnState {
  readonly csrfHash: string;
  readonly threadExists: boolean;
  readonly titleSource: "pending" | "auto";
  readonly dailyLimitInr: number;
  readonly expiresAtIso: string;
  readonly spentInr: number;
  readonly precheckCount?: number;
  readonly precheckTokens?: number;
}

function createTurnMockDb(state: MockTurnState) {
  let postSessionWaves = 0;
  let releasedCredits = false;
  let settledCredits = false;
  let precheckQueryCount = 0;
  let updatedTitleInFinalBatch: string | null = null;

  const db = {
    prepare(sql: string) {
      let bound: readonly unknown[] = [];
      const stmt = {
        sql,
        get params() {
          return bound;
        },
        bind(...args: unknown[]) {
          bound = args;
          return stmt;
        },
        async first<T>() {
          if (sql.includes("FROM sessions s")) {
            return {
              token_hash: "tok_turn_1",
              user_id: "usr_turn_1",
              csrf_hash: state.csrfHash,
              preview_role: null,
              expires_at: Date.now() + 60_000,
              display_name: "Learner",
              avatar_url: null,
              is_admin: 0,
            } as unknown as T;
          }
          postSessionWaves += 1;
          if (sql.includes("COUNT(*) AS cnt")) {
            precheckQueryCount += 1;
            return {
              cnt: state.precheckCount ?? 1,
              total_tokens: state.precheckTokens ?? 10,
            } as unknown as T;
          }
          return null;
        },
        async all<T>() {
          postSessionWaves += 1;
          if (sql.includes("SELECT id, role, content_text, token_estimate, created_at")) {
            return {
              results: Array.from({ length: 4 }, (_, idx) => ({
                id: `msg_cmp_${idx}`,
                role: idx % 2 === 0 ? "user" : "assistant",
                content_text: `Historical message ${idx}`,
                token_estimate: 2_500,
                created_at: 1_700_000_000_000 + idx,
              })) as unknown as T[],
            };
          }
          if (sql.includes("SELECT role, content_text FROM messages")) {
            return {
              results: [{ role: "user", content_text: "Refreshed message" }] as unknown as T[],
            };
          }
          return { results: [] as T[] };
        },
        async run() {
          postSessionWaves += 1;
          return { meta: { changes: 1 } };
        },
      };
      return stmt;
    },
    async batch(stmts: D1PreparedStatement[]) {
      postSessionWaves += 1;
      return stmts.map((rawStmt) => {
        const s = rawStmt as unknown as { sql: string; params: readonly unknown[] };
        if (s.sql.includes("FROM threads t")) {
          return {
            success: true,
            results: state.threadExists
              ? [
                  {
                    id: "thr_1",
                    title: state.titleSource === "pending" ? "New learning thread" : "Existing Title",
                    title_source: state.titleSource,
                    mode: "guided_chat",
                    active_compaction_id: null,
                    active_compaction_summary: null,
                  },
                ]
              : [],
            meta: {},
          };
        }
        if (s.sql.includes("FROM user_preferences")) {
          return { success: true, results: [{ moderation_opt_out: 1 }], meta: {} };
        }
        if (s.sql.includes("FROM app_settings")) {
          return {
            success: true,
            results: [
              { key: "credits.daily_limit_inr", value_json: JSON.stringify(state.dailyLimitInr) },
              { key: "credits.expires_at", value_json: JSON.stringify(state.expiresAtIso) },
            ],
            meta: {},
          };
        }
        if (s.sql.includes("INSERT INTO credit_reservations")) {
          const estimated = Number(s.params[3] ?? 0);
          const limit = Number(s.params[6] ?? state.dailyLimitInr);
          const allowed = Number((state.spentInr + estimated).toFixed(4)) <= Number(limit.toFixed(4));
          return {
            success: true,
            results: [],
            meta: { changes: allowed ? 1 : 0 },
          };
        }
        if (s.sql.includes("FROM prompts p")) {
          return {
            success: true,
            results: [
              {
                slug: "mode.guided_chat",
                allowed_vars_json: '["active_node_context","compaction_summary"]',
                version_id: "pv_mode",
                content_md: "You are a mentor. {{compaction_summary}}",
              },
              {
                slug: "compaction.summarize",
                allowed_vars_json: '["transcript_chunk"]',
                version_id: "pv_cmp",
                content_md: "Summarize {{transcript_chunk}}",
              },
              {
                slug: "title.generate",
                allowed_vars_json: '["first_message"]',
                version_id: "pv_title",
                content_md: "Short title for: {{first_message}}",
              },
            ],
            meta: {},
          };
        }
        if (s.sql.includes("COUNT(*) AS cnt")) {
          precheckQueryCount += 1;
          return {
            success: true,
            results: [{ cnt: state.precheckCount ?? 1, total_tokens: state.precheckTokens ?? 10 }],
            meta: {},
          };
        }
        if (s.sql.includes("SELECT role, content_text FROM messages")) {
          return {
            success: true,
            results: [{ role: "user", content_text: "Explain D1 batching" }],
            meta: {},
          };
        }
        if (s.sql.includes("SET status = 'released'")) {
          releasedCredits = true;
        }
        if (s.sql.includes("SET status = 'settled'")) {
          settledCredits = true;
        }
        if (s.sql.includes("UPDATE threads") && s.sql.includes("SET title = ?1")) {
          updatedTitleInFinalBatch = String(s.params[0] ?? "");
          return { success: true, results: [], meta: { changes: 1 } };
        }
        return { success: true, results: [], meta: {} };
      });
    },
  } as unknown as D1Database;

  return {
    db,
    getPostSessionWaves: () => postSessionWaves,
    wasCreditsReleased: () => releasedCredits,
    wasCreditsSettled: () => settledCredits,
    getPrecheckQueryCount: () => precheckQueryCount,
    getUpdatedTitle: () => updatedTitleInFinalBatch,
  };
}

describe("getCreditPolicy and POST /api/threads/:id/turn D1 waterfall", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("loads credit policy in 1 app_settings IN query and fails closed on missing values", async () => {
    const queries: string[] = [];
    const mockDb = {
      prepare(sql: string) {
        const stmt = {
          bind() {
            return stmt;
          },
          async all<T>() {
            queries.push(sql);
            return {
              results: [
                { key: "credits.daily_limit_inr", value_json: "25" },
                { key: "credits.expires_at", value_json: '"2099-01-01T00:00:00Z"' },
              ] as unknown as T[],
            };
          },
        };
        return stmt;
      },
    } as unknown as D1Database;

    const policy = await getCreditPolicy(mockDb, 1_700_000_000_000);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("WHERE key IN (?1, ?2)");
    expect(policy.dailyLimitInr).toBe(25);
    expect(policy.expiresAtIso).toBe("2099-01-01T00:00:00Z");
  });

  it("completes hosted first turn in <= 3 post-session D1 waves and overlaps title + completion requests", async () => {
    const csrfToken = "csrf-turn-first-123456";
    const csrfHash = await sha256Hex(csrfToken);
    const mock = createTurnMockDb({
      csrfHash,
      threadExists: true,
      titleSource: "pending",
      dailyLimitInr: 10,
      expiresAtIso: "2099-01-01T00:00:00Z",
      spentInr: 0,
    });

    let activeFetches = 0;
    let maxConcurrentFetches = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      activeFetches += 1;
      maxConcurrentFetches = Math.max(maxConcurrentFetches, activeFetches);
      await new Promise((resolve) => setTimeout(resolve, 15));
      const reqBody = JSON.parse(String(init?.body ?? "{}")) as { max_tokens?: number };
      activeFetches -= 1;

      const content = reqBody.max_tokens === 256 ? "D1 Batching Basics" : "Batching reduces round-trips.";
      return new Response(
        JSON.stringify({
          model: "sarvam-105b",
          choices: [{ message: { content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const res = await worker.fetch(
      new Request("https://prismoar.example.com/api/threads/thr_1/turn", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://prismoar.example.com",
          Cookie: `__Host-session=session_token_turn_0123456789abcdef; __Host-csrf=${csrfToken}`,
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({ message: "Explain D1 batching" }),
      }),
      {
        APP_ORIGIN: "https://prismoar.example.com",
        ENVIRONMENT: "production",
        SARVAM_API_KEY: "hosted-key-test",
        DB: mock.db,
      },
    );

    expect(res.status).toBe(200);
    expect(mock.getPostSessionWaves()).toBeLessThanOrEqual(3);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(maxConcurrentFetches).toBe(2);

    const body = (await res.json()) as ApiEnvelope<{
      title: string;
      titleSource: string;
      assistantMessage: { contentText: string };
    }>;
    expect(body.data?.title).toBe("D1 Batching Basics");
    expect(body.data?.titleSource).toBe("auto");
    expect(body.data?.assistantMessage.contentText).toBe("Batching reduces round-trips.");
  });

  it("completes subsequent turn in <= 3 post-session D1 waves without calling title generation", async () => {
    const csrfToken = "csrf-turn-next-123456";
    const csrfHash = await sha256Hex(csrfToken);
    const mock = createTurnMockDb({
      csrfHash,
      threadExists: true,
      titleSource: "auto",
      dailyLimitInr: 10,
      expiresAtIso: "2099-01-01T00:00:00Z",
      spentInr: 0,
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          model: "sarvam-105b",
          choices: [{ message: { content: "Follow-up reply." }, finish_reason: "stop" }],
          usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const res = await worker.fetch(
      new Request("https://prismoar.example.com/api/threads/thr_1/turn", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://prismoar.example.com",
          Cookie: `__Host-session=session_token_turn_0123456789abcdef; __Host-csrf=${csrfToken}`,
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({ message: "Next question" }),
      }),
      {
        APP_ORIGIN: "https://prismoar.example.com",
        ENVIRONMENT: "production",
        SARVAM_API_KEY: "hosted-key-test",
        DB: mock.db,
      },
    );

    expect(res.status).toBe(200);
    expect(mock.getPostSessionWaves()).toBeLessThanOrEqual(3);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("preserves 404, 400, 402, 429, and 502 error paths with credit release and no title mutation", async () => {
    const csrfToken = "csrf-turn-err-123456";
    const csrfHash = await sha256Hex(csrfToken);

    const sendTurn = async (state: MockTurnState, payload: unknown) => {
      const mock = createTurnMockDb(state);
      const res = await worker.fetch(
        new Request("https://prismoar.example.com/api/threads/thr_1/turn", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://prismoar.example.com",
            Cookie: `__Host-session=session_token_turn_0123456789abcdef; __Host-csrf=${csrfToken}`,
            "X-CSRF-Token": csrfToken,
          },
          body: JSON.stringify(payload),
        }),
        {
          APP_ORIGIN: "https://prismoar.example.com",
          ENVIRONMENT: "production",
          SARVAM_API_KEY: "hosted-key-test",
          DB: mock.db,
        },
      );
      return { res, mock };
    };

    // 404 before 400 even when message is empty.
    const r404 = await sendTurn(
      {
        csrfHash,
        threadExists: false,
        titleSource: "pending",
        dailyLimitInr: 10,
        expiresAtIso: "2099-01-01T00:00:00Z",
        spentInr: 0,
      },
      { message: "" },
    );
    expect(r404.res.status).toBe(404);

    // 400 INVALID_MESSAGE.
    const r400 = await sendTurn(
      {
        csrfHash,
        threadExists: true,
        titleSource: "pending",
        dailyLimitInr: 10,
        expiresAtIso: "2099-01-01T00:00:00Z",
        spentInr: 0,
      },
      { message: "" },
    );
    expect(r400.res.status).toBe(400);

    // 402 HOSTED_CREDITS_DISABLED.
    const r402 = await sendTurn(
      {
        csrfHash,
        threadExists: true,
        titleSource: "pending",
        dailyLimitInr: 0,
        expiresAtIso: "2099-01-01T00:00:00Z",
        spentInr: 0,
      },
      { message: "Hello" },
    );
    expect(r402.res.status).toBe(402);

    // 429 DAILY_CREDIT_LIMIT_REACHED.
    const r429 = await sendTurn(
      {
        csrfHash,
        threadExists: true,
        titleSource: "pending",
        dailyLimitInr: 1,
        expiresAtIso: "2099-01-01T00:00:00Z",
        spentInr: 0.9,
      },
      { message: "Hello" },
    );
    expect(r429.res.status).toBe(429);

    // 502 TURN_UPSTREAM_FAILED settles credits when parallel title call spent tokens, and never mutates title.
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const reqBody = JSON.parse(String(init?.body ?? "{}")) as { max_tokens?: number };
      if (reqBody.max_tokens === 256) {
        return new Response(
          JSON.stringify({
            model: "sarvam-105b",
            choices: [{ message: { content: "Should Not Persist" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("upstream error", { status: 500 });
    });

    const r502WithTitleTokens = await sendTurn(
      {
        csrfHash,
        threadExists: true,
        titleSource: "pending",
        dailyLimitInr: 10,
        expiresAtIso: "2099-01-01T00:00:00Z",
        spentInr: 0,
      },
      { message: "Hello" },
    );
    expect(r502WithTitleTokens.res.status).toBe(502);
    expect(r502WithTitleTokens.mock.wasCreditsSettled()).toBe(true);
    expect(r502WithTitleTokens.mock.wasCreditsReleased()).toBe(false);
    expect(r502WithTitleTokens.mock.getUpdatedTitle()).toBeNull();

    // 502 with zero auxiliary tokens (both main and title fail) releases credits and never mutates title.
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("upstream error", { status: 500 }));
    const r502ZeroAux = await sendTurn(
      {
        csrfHash,
        threadExists: true,
        titleSource: "pending",
        dailyLimitInr: 10,
        expiresAtIso: "2099-01-01T00:00:00Z",
        spentInr: 0,
      },
      { message: "Hello" },
    );
    expect(r502ZeroAux.res.status).toBe(502);
    expect(r502ZeroAux.mock.wasCreditsReleased()).toBe(true);
    expect(r502ZeroAux.mock.wasCreditsSettled()).toBe(false);
    expect(r502ZeroAux.mock.getUpdatedTitle()).toBeNull();
  });

  it("does not execute COMPACTION_PRECHECK_SQL a second time when a turn triggers compaction", async () => {
    const csrfToken = "csrf-turn-compact-precheck-123";
    const csrfHash = await sha256Hex(csrfToken);
    const mock = createTurnMockDb({
      csrfHash,
      threadExists: true,
      titleSource: "auto",
      dailyLimitInr: 10,
      expiresAtIso: "2099-01-01T00:00:00Z",
      spentInr: 0,
      precheckCount: 6,
      precheckTokens: 10_000,
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            model: "sarvam-105b",
            choices: [{ message: { content: "Compaction or reply." }, finish_reason: "stop" }],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );

    const res = await worker.fetch(
      new Request("https://prismoar.example.com/api/threads/thr_1/turn", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://prismoar.example.com",
          Cookie: `__Host-session=session_token_turn_0123456789abcdef; __Host-csrf=${csrfToken}`,
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({ message: "Trigger compaction", contextLength: 8_192 }),
      }),
      {
        APP_ORIGIN: "https://prismoar.example.com",
        ENVIRONMENT: "production",
        SARVAM_API_KEY: "hosted-key-test",
        DB: mock.db,
      },
    );

    expect(res.status).toBe(200);
    expect(mock.getPrecheckQueryCount()).toBe(1);
  });

  it("executes GET /api/me/credits post-auth reads in a single D1 batch wave and handles missing/invalid rows", async () => {
    const runCreditsCase = async (opts: {
      readonly policyRows: ReadonlyArray<{ key: string; value_json: string }>;
      readonly balanceRows: ReadonlyArray<{ spent_inr: number; reserved_inr: number }>;
      readonly byokRows: ReadonlyArray<{ expires_at: number }>;
    }) => {
      let postSessionWaves = 0;
      let batchCalls = 0;
      const db = {
        prepare(sql: string) {
          const stmt = {
            sql,
            bind() {
              return stmt;
            },
            async first<T>() {
              if (sql.includes("FROM sessions s")) {
                return {
                  token_hash: "tok_cred_1",
                  user_id: "usr_cred_1",
                  csrf_hash: "csrf_unused",
                  preview_role: null,
                  expires_at: Date.now() + 60_000,
                  display_name: "Learner",
                  avatar_url: null,
                  is_admin: 0,
                } as unknown as T;
              }
              postSessionWaves += 1;
              return null;
            },
            async all<T>() {
              postSessionWaves += 1;
              return { results: [] as T[] };
            },
          };
          return stmt;
        },
        async batch(stmts: D1PreparedStatement[]) {
          postSessionWaves += 1;
          batchCalls += 1;
          return stmts.map((rawStmt) => {
            const s = rawStmt as unknown as { sql: string };
            if (s.sql.includes("FROM app_settings")) {
              return { success: true, results: [...opts.policyRows], meta: {} };
            }
            if (s.sql.includes("FROM credit_balances")) {
              return { success: true, results: [...opts.balanceRows], meta: {} };
            }
            if (s.sql.includes("FROM byok_credentials")) {
              return { success: true, results: [...opts.byokRows], meta: {} };
            }
            return { success: true, results: [], meta: {} };
          });
        },
      } as unknown as D1Database;

      const res = await worker.fetch(
        new Request("https://prismoar.example.com/api/me/credits", {
          method: "GET",
          headers: {
            Cookie: "__Host-session=session_token_credits_0123456789",
          },
        }),
        {
          APP_ORIGIN: "https://prismoar.example.com",
          ENVIRONMENT: "production",
          DB: db,
        },
      );
      const body = (await res.json()) as ApiEnvelope<{
        percentUsed: number;
        dailyLimitInr: number;
        expiresAt: string;
        byokSaved: boolean;
        byokExpiresAt: number | null;
      }>;
      return { res, body, postSessionWaves, batchCalls };
    };

    // Standard populated case: 1 batched post-auth D1 wave.
    const populated = await runCreditsCase({
      policyRows: [
        { key: "credits.daily_limit_inr", value_json: "20" },
        { key: "credits.expires_at", value_json: '"2099-01-01T00:00:00Z"' },
      ],
      balanceRows: [{ spent_inr: 4, reserved_inr: 1 }],
      byokRows: [{ expires_at: 2_000_000_000_000 }],
    });
    expect(populated.res.status).toBe(200);
    expect(populated.postSessionWaves).toBe(1);
    expect(populated.batchCalls).toBe(1);
    expect(populated.body.data).toEqual({
      percentUsed: 25,
      dailyLimitInr: 20,
      expiresAt: "2099-01-01T00:00:00Z",
      byokSaved: true,
      byokExpiresAt: 2_000_000_000_000,
    });

    // Missing credit_balances & missing/expired byok_credentials rows.
    const missingRows = await runCreditsCase({
      policyRows: [
        { key: "credits.daily_limit_inr", value_json: "10" },
        { key: "credits.expires_at", value_json: '"2099-01-01T00:00:00Z"' },
      ],
      balanceRows: [],
      byokRows: [],
    });
    expect(missingRows.postSessionWaves).toBe(1);
    expect(missingRows.body.data).toEqual({
      percentUsed: 0,
      dailyLimitInr: 10,
      expiresAt: "2099-01-01T00:00:00Z",
      byokSaved: false,
      byokExpiresAt: null,
    });

    // Zero or invalid credits.daily_limit_inr fails closed to 100% used.
    const invalidPolicy = await runCreditsCase({
      policyRows: [{ key: "credits.daily_limit_inr", value_json: "not-valid-json" }],
      balanceRows: [],
      byokRows: [],
    });
    expect(invalidPolicy.postSessionWaves).toBe(1);
    expect(invalidPolicy.body.data).toEqual({
      percentUsed: 100,
      dailyLimitInr: 0,
      expiresAt: "",
      byokSaved: false,
      byokExpiresAt: null,
    });
  });

  it("folds post-compaction refresh and title-race read into db.batch on both JSON and SSE paths", async () => {
    const csrfToken = "csrf-turn-fold-batch-123";
    const csrfHash = await sha256Hex(csrfToken);

    for (const wantsStream of [false, true]) {
      let postSessionWaves = 0;
      let standaloneRefreshQueries = 0;
      let standaloneTitleFallbackQueries = 0;
      let compactionBatchHasRefresh = false;
      let finalBatchHasTitleRead = false;

      const db = {
        prepare(sql: string) {
          let bound: readonly unknown[] = [];
          const stmt = {
            sql,
            get params() {
              return bound;
            },
            bind(...args: unknown[]) {
              bound = args;
              return stmt;
            },
            async first<T>() {
              if (sql.includes("FROM sessions s")) {
                return {
                  token_hash: "tok_fold_1",
                  user_id: "usr_fold_1",
                  csrf_hash: csrfHash,
                  preview_role: null,
                  expires_at: Date.now() + 60_000,
                  display_name: "Learner",
                  avatar_url: null,
                  is_admin: 0,
                } as unknown as T;
              }
              postSessionWaves += 1;
              if (sql.includes("SELECT title, title_source FROM threads")) {
                standaloneTitleFallbackQueries += 1;
                return { title: "Manual Renamed Title", title_source: "manual" } as unknown as T;
              }
              return null;
            },
            async all<T>() {
              postSessionWaves += 1;
              if (sql.includes("SELECT id, role, content_text, token_estimate, created_at")) {
                return {
                  results: Array.from({ length: 4 }, (_, idx) => ({
                    id: `msg_cmp_${idx}`,
                    role: idx % 2 === 0 ? "user" : "assistant",
                    content_text: `Historical message ${idx}`,
                    token_estimate: 2_500,
                    created_at: 1_700_000_000_000 + idx,
                  })) as unknown as T[],
                };
              }
              if (sql.includes("SELECT role, content_text FROM messages")) {
                standaloneRefreshQueries += 1;
                return {
                  results: [{ role: "user", content_text: "Standalone refresh" }] as unknown as T[],
                };
              }
              return { results: [] as T[] };
            },
            async run() {
              if (!sql.includes("INTO request_logs")) {
                postSessionWaves += 1;
              }
              return { meta: { changes: 1 } };
            },
          };
          return stmt;
        },
        async batch(stmts: D1PreparedStatement[]) {
          postSessionWaves += 1;
          const sqls = stmts.map((s) => (s as unknown as { sql: string }).sql);
          if (
            sqls.some((s) => s.includes("INSERT INTO compactions")) &&
            sqls.some((s) => s.includes("SELECT role, content_text FROM messages"))
          ) {
            compactionBatchHasRefresh = true;
          }
          if (
            sqls.some((s) => s.includes("UPDATE threads") && s.includes("SET title = ?1")) &&
            sqls.some((s) => s.includes("SELECT title, title_source FROM threads"))
          ) {
            finalBatchHasTitleRead = true;
          }

          return stmts.map((rawStmt) => {
            const s = rawStmt as unknown as { sql: string };
            if (s.sql.includes("FROM threads t")) {
              return {
                success: true,
                results: [
                  {
                    id: "thr_1",
                    title: "New learning thread",
                    title_source: "pending",
                    mode: "guided_chat",
                    active_compaction_id: null,
                    active_compaction_summary: null,
                  },
                ],
                meta: {},
              };
            }
            if (s.sql.includes("FROM user_preferences")) {
              return { success: true, results: [{ moderation_opt_out: 1 }], meta: {} };
            }
            if (s.sql.includes("FROM app_settings")) {
              return {
                success: true,
                results: [
                  { key: "credits.daily_limit_inr", value_json: "25" },
                  { key: "credits.expires_at", value_json: '"2099-01-01T00:00:00Z"' },
                ],
                meta: {},
              };
            }
            if (s.sql.includes("INSERT INTO credit_reservations")) {
              return { success: true, results: [], meta: { changes: 1 } };
            }
            if (s.sql.includes("FROM prompts p")) {
              return {
                success: true,
                results: [
                  {
                    slug: "mode.guided_chat",
                    allowed_vars_json: '["active_node_context","compaction_summary"]',
                    version_id: "pv_mode",
                    content_md: "You are a mentor. {{compaction_summary}}",
                  },
                  {
                    slug: "compaction.summarize",
                    allowed_vars_json: '["transcript_chunk"]',
                    version_id: "pv_cmp",
                    content_md: "Summarize {{transcript_chunk}}",
                  },
                  {
                    slug: "title.generate",
                    allowed_vars_json: '["first_message"]',
                    version_id: "pv_title",
                    content_md: "Short title for: {{first_message}}",
                  },
                ],
                meta: {},
              };
            }
            if (s.sql.includes("COUNT(*) AS cnt")) {
              return { success: true, results: [{ cnt: 6, total_tokens: 10_000 }], meta: {} };
            }
            if (s.sql.includes("SELECT role, content_text FROM messages")) {
              return {
                success: true,
                results: [{ role: "user", content_text: "Batched refreshed message" }],
                meta: {},
              };
            }
            if (s.sql.includes("UPDATE threads") && s.sql.includes("SET title = ?1")) {
              // Simulate a concurrent manual rename race (0 rows updated).
              return { success: true, results: [], meta: { changes: 0 } };
            }
            if (s.sql.includes("SELECT title, title_source FROM threads")) {
              return {
                success: true,
                results: [{ title: "Manual Renamed Title", title_source: "manual" }],
                meta: {},
              };
            }
            return { success: true, results: [], meta: { changes: 1 } };
          });
        },
      } as unknown as D1Database;

      vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
        const reqBody = JSON.parse(String(init?.body ?? "{}")) as { stream?: boolean; max_tokens?: number };
        if (reqBody.stream) {
          const sse = [
            'data: {"model":"sarvam-105b","choices":[{"delta":{"content":"Streamed reply"}}]}',
            'data: {"model":"sarvam-105b","choices":[],"usage":{"prompt_tokens":20,"completion_tokens":5,"total_tokens":25}}',
            "data: [DONE]",
            "",
          ].join("\n\n");
          return new Response(sse, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        return new Response(
          JSON.stringify({
            model: "sarvam-105b",
            choices: [
              {
                message: { content: reqBody.max_tokens === 256 ? "Auto Title" : "Compacted or JSON reply" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      });

      const pending: Promise<unknown>[] = [];
      const ctx = {
        waitUntil(promise: Promise<unknown>) {
          pending.push(promise);
        },
        passThroughOnException() {},
      } as unknown as ExecutionContext;

      const res = await worker.fetch(
        new Request("https://prismoar.example.com/api/threads/thr_1/turn", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(wantsStream ? { Accept: "text/event-stream" } : {}),
            Origin: "https://prismoar.example.com",
            Cookie: `__Host-session=session_token_turn_0123456789abcdef; __Host-csrf=${csrfToken}`,
            "X-CSRF-Token": csrfToken,
          },
          body: JSON.stringify({
            message: "Trigger compaction and title race",
            contextLength: 8_192,
            ...(wantsStream ? { stream: true } : {}),
          }),
        }),
        {
          APP_ORIGIN: "https://prismoar.example.com",
          ENVIRONMENT: "production",
          SARVAM_API_KEY: "hosted-key-test",
          DB: db,
        },
        ctx,
      );

      expect(res.status).toBe(200);
      if (wantsStream) {
        const text = await res.text();
        await Promise.allSettled(pending);
        expect(text).toContain("Manual Renamed Title");
      } else {
        const body = (await res.json()) as ApiEnvelope<{ title: string; titleSource: string }>;
        expect(body.data?.title).toBe("Manual Renamed Title");
        expect(body.data?.titleSource).toBe("manual");
      }

      expect(compactionBatchHasRefresh).toBe(true);
      expect(finalBatchHasTitleRead).toBe(true);
      expect(standaloneRefreshQueries).toBe(0);
      expect(standaloneTitleFallbackQueries).toBe(0);
      // Worst-case: Wave 1 (preflight) + Wave 2 (reserve + msg + prompts + precheck + recent) + Compaction read + Compaction commit batch + Final batch = 5
      expect(postSessionWaves).toBeLessThanOrEqual(5);
    }
  });

  it("enforces pre-LLM D1 round-trip budgets across hosted SSE (<=3), hosted JSON+Idempotency (<=4), and compacted hosted SSE (<=5)", async () => {
    const setupHarness = async (seedHistoryForCompaction: boolean) => {
      const { sqlite, db, close } = createSqliteD1Harness();
      sqlite.exec(SEED_SQL);
      const now = Date.now();
      const userId = "usr_rt_1";
      const threadId = "thr_rt_1";
      const rawSession = "session_token_roundtrip_0123456789";
      const rawCsrf = "csrf_token_roundtrip_0123456789";
      const sessionHash = await sha256Hex(rawSession);
      const csrfHash = await sha256Hex(rawCsrf);

      sqlite
        .prepare(`INSERT INTO users (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)`)
        .run(userId, "RoundTrip Learner", now, now);
      sqlite
        .prepare(
          `INSERT INTO sessions (token_hash, user_id, csrf_hash, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(sessionHash, userId, csrfHash, now + 86_400_000, now);
      sqlite
        .prepare(
          `INSERT INTO threads (id, user_id, title, title_source, mode, last_activity_at, expires_at, created_at)
           VALUES (?, ?, 'Round-trip Budget', 'manual', 'guided_chat', ?, ?, ?)`,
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

      if (seedHistoryForCompaction) {
        for (let i = 0; i < 6; i += 1) {
          sqlite
            .prepare(
              `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
               VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(
              `msg_hist_${i}`,
              threadId,
              i % 2 === 0 ? "user" : "assistant",
              `Historical context ${i}`,
              2_000,
              now - 60_000 + i * 1_000,
            );
        }
      }

      let mainLlmStarted = false;
      let preLlmRoundTrips = 0;
      let standalonePostCompactionSelects = 0;

      const wrapPrepared = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => {
        const proxy = {
          bind(...values: unknown[]) {
            return wrapPrepared(stmt.bind(...values), sql);
          },
          async first<T>(colName?: string) {
            if (!mainLlmStarted) {
              preLlmRoundTrips += 1;
            }
            return colName === undefined ? stmt.first<T>() : stmt.first<T>(colName);
          },
          async all<T>() {
            if (!mainLlmStarted) {
              preLlmRoundTrips += 1;
            }
            if (sql.includes("SELECT role, content_text FROM messages")) {
              standalonePostCompactionSelects += 1;
            }
            return stmt.all<T>();
          },
          async run<T>() {
            if (!mainLlmStarted && !sql.includes("INTO request_logs")) {
              preLlmRoundTrips += 1;
            }
            return stmt.run<T>();
          },
          async raw<T>(options?: { columnNames?: boolean }) {
            if (!mainLlmStarted) {
              preLlmRoundTrips += 1;
            }
            return options?.columnNames === true
              ? stmt.raw<T>({ columnNames: true })
              : stmt.raw<T>({ columnNames: false });
          },
          _inner: stmt,
        };
        return proxy as unknown as D1PreparedStatement;
      };

      const instrumentedDb = {
        prepare(sql: string) {
          return wrapPrepared(db.prepare(sql), sql);
        },
        async batch<T>(stmts: D1PreparedStatement[]) {
          if (!mainLlmStarted) {
            preLlmRoundTrips += 1;
          }
          const unwrapped = stmts.map(
            (s) => (s as unknown as { _inner?: D1PreparedStatement })._inner ?? s,
          );
          return db.batch<T>(unwrapped);
        },
        exec: db.exec.bind(db),
        withSession: db.withSession.bind(db),
        dump: db.dump.bind(db),
      } as unknown as D1Database;

      const pending: Promise<unknown>[] = [];
      const ctx = {
        waitUntil(promise: Promise<unknown>) {
          pending.push(promise);
        },
        passThroughOnException() {},
      } as unknown as ExecutionContext;

      return {
        db: instrumentedDb,
        ctx,
        flush: async () => {
          await Promise.allSettled(pending);
        },
        close,
        threadId,
        cookieHeader: `__Host-session=${rawSession}; __Host-csrf=${rawCsrf}`,
        csrfToken: rawCsrf,
        markMainLlmStarted: () => {
          mainLlmStarted = true;
        },
        getPreLlmRoundTrips: () => preLlmRoundTrips,
        getStandalonePostCompactionSelects: () => standalonePostCompactionSelects,
      };
    };

    // 1. Hosted SSE turn (no compaction) <= 3 pre-LLM D1 round-trips
    const sseHarness = await setupHarness(false);
    try {
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        sseHarness.markMainLlmStarted();
        const sse = [
          'data: {"model":"sarvam-105b","choices":[{"delta":{"content":"Fast SSE"},"finish_reason":"stop"}]}',
          'data: {"model":"sarvam-105b","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":4,"total_tokens":14}}',
          "data: [DONE]",
          "",
        ].join("\n\n");
        return new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      });

      const res = await worker.fetch(
        new Request(`https://prismoar.example.com/api/threads/${sseHarness.threadId}/turn`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
            Origin: "https://prismoar.example.com",
            Cookie: sseHarness.cookieHeader,
            "X-CSRF-Token": sseHarness.csrfToken,
          },
          body: JSON.stringify({ message: "Hello SSE", model: "sarvam-105b", stream: true }),
        }),
        {
          APP_ORIGIN: "https://prismoar.example.com",
          ENVIRONMENT: "production",
          SARVAM_API_KEY: "hosted-key-test",
          DB: sseHarness.db,
        },
        sseHarness.ctx,
      );
      expect(res.status).toBe(200);
      await res.text();
      await sseHarness.flush();
      expect(sseHarness.getPreLlmRoundTrips()).toBeLessThanOrEqual(3);
    } finally {
      sseHarness.close();
      vi.restoreAllMocks();
    }

    // 2. Hosted JSON turn with Idempotency-Key (no compaction) <= 4 pre-LLM D1 round-trips
    const jsonHarness = await setupHarness(false);
    try {
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        jsonHarness.markMainLlmStarted();
        return new Response(
          JSON.stringify({
            model: "sarvam-105b",
            choices: [{ message: { content: "Fast JSON" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      });

      const res = await worker.fetch(
        new Request(`https://prismoar.example.com/api/threads/${jsonHarness.threadId}/turn`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": "idem-rt-budget-1",
            Origin: "https://prismoar.example.com",
            Cookie: jsonHarness.cookieHeader,
            "X-CSRF-Token": jsonHarness.csrfToken,
          },
          body: JSON.stringify({ message: "Hello JSON", model: "sarvam-105b" }),
        }),
        {
          APP_ORIGIN: "https://prismoar.example.com",
          ENVIRONMENT: "production",
          SARVAM_API_KEY: "hosted-key-test",
          DB: jsonHarness.db,
        },
        jsonHarness.ctx,
      );
      expect(res.status).toBe(200);
      await res.json();
      await jsonHarness.flush();
      expect(jsonHarness.getPreLlmRoundTrips()).toBeLessThanOrEqual(4);
    } finally {
      jsonHarness.close();
      vi.restoreAllMocks();
    }

    // 3. Compacted hosted SSE turn <= 5 pre-LLM D1 round-trips and 0 standalone post-compaction SELECTs
    const compactHarness = await setupHarness(true);
    try {
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
        const reqBody = JSON.parse(String(init?.body ?? "{}")) as { stream?: boolean };
        if (reqBody.stream) {
          compactHarness.markMainLlmStarted();
          const sse = [
            'data: {"model":"sarvam-105b","choices":[{"delta":{"content":"Compacted SSE"},"finish_reason":"stop"}]}',
            'data: {"model":"sarvam-105b","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":4,"total_tokens":14}}',
            "data: [DONE]",
            "",
          ].join("\n\n");
          return new Response(sse, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        return new Response(
          JSON.stringify({
            model: "sarvam-105b",
            choices: [{ message: { content: "Compacted summary" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 50, completion_tokens: 15, total_tokens: 65 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      });

      const res = await worker.fetch(
        new Request(`https://prismoar.example.com/api/threads/${compactHarness.threadId}/turn`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
            Origin: "https://prismoar.example.com",
            Cookie: compactHarness.cookieHeader,
            "X-CSRF-Token": compactHarness.csrfToken,
          },
          body: JSON.stringify({
            message: "Continue after compaction",
            model: "sarvam-105b",
            contextLength: 8_192,
            stream: true,
          }),
        }),
        {
          APP_ORIGIN: "https://prismoar.example.com",
          ENVIRONMENT: "production",
          SARVAM_API_KEY: "hosted-key-test",
          DB: compactHarness.db,
        },
        compactHarness.ctx,
      );
      expect(res.status).toBe(200);
      await res.text();
      await compactHarness.flush();
      expect(compactHarness.getPreLlmRoundTrips()).toBeLessThanOrEqual(5);
      expect(compactHarness.getStandalonePostCompactionSelects()).toBe(0);
    } finally {
      compactHarness.close();
      vi.restoreAllMocks();
    }
  });
});
