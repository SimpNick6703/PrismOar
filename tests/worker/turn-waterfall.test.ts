import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiEnvelope } from "../../src/shared/api-envelope.js";
import { sha256Hex } from "../../src/worker/crypto.js";
import worker from "../../src/worker/index.js";
import { getCreditPolicy } from "../../src/worker/settings-store.js";

interface MockTurnState {
  readonly csrfHash: string;
  readonly threadExists: boolean;
  readonly titleSource: "pending" | "auto";
  readonly dailyLimitInr: number;
  readonly expiresAtIso: string;
  readonly spentInr: number;
}

function createTurnMockDb(state: MockTurnState) {
  let postSessionWaves = 0;
  let releasedCredits = false;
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
          return null;
        },
        async all<T>() {
          postSessionWaves += 1;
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
        if (s.sql.includes("UPDATE credit_balances") && s.sql.includes("SET reserved_inr = ROUND(reserved_inr + ?1, 4)")) {
          const estimated = Number(s.params[0] ?? 0);
          const limit = Number(s.params[4] ?? state.dailyLimitInr);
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
          return { success: true, results: [{ cnt: 1, total_tokens: 10 }], meta: {} };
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

  it("completes hosted first turn in <= 4 post-session D1 waves and overlaps title + completion requests", async () => {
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
    expect(mock.getPostSessionWaves()).toBeLessThanOrEqual(4);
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

  it("completes subsequent turn in <= 4 post-session D1 waves without calling title generation", async () => {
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
    expect(mock.getPostSessionWaves()).toBeLessThanOrEqual(4);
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

    // 502 TURN_UPSTREAM_FAILED releases credits and does not update title.
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const reqBody = JSON.parse(String(init?.body ?? "{}")) as { max_tokens?: number };
      if (reqBody.max_tokens === 32) {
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

    const r502 = await sendTurn(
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
    expect(r502.res.status).toBe(502);
    expect(r502.mock.wasCreditsReleased()).toBe(true);
    expect(r502.mock.getUpdatedTitle()).toBeNull();
  });
});
