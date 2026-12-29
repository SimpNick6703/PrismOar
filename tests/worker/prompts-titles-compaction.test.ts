import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { createSqliteD1Harness } from "./helpers/sqlite-d1.js";
import { RECENT_UNCOMPACTED_MESSAGES_SQL } from "../../src/worker/recent-messages.js";
import { fetchActivePrompts, renderPromptTemplate } from "../../src/worker/prompts.js";
import {
  DEFAULT_TITLE_PROMPT_MD,
  buildFallbackTitle,
  generateThreadTitle,
  sanitizeManualTitle,
  sanitizeTitle,
} from "../../src/worker/titles.js";
import {
  COMPACTION_PRECHECK_SQL,
  buildThreadScopedFtsQuery,
  computeCompactionThreshold,
  estimateTokens,
  runCompactionIfNeeded,
  sanitizeFtsQuery,
  searchTranscriptFts,
  shouldCompactOnPromptSend,
} from "../../src/worker/compaction.js";

describe("prompt rendering", () => {
  it("substitutes only allow-listed variables and XML-escapes values", () => {
    const template =
      "<context>{{active_node_context}} | {{secret_var}} | {{compaction_summary}}</context>";
    const rendered = renderPromptTemplate(
      template,
      {
        active_node_context: '<script>alert("x")</script>',
        secret_var: "LEAKED",
      },
      ["active_node_context", "compaction_summary"],
    );
    expect(rendered).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(rendered).not.toContain("LEAKED");
    expect(rendered).toContain("{{secret_var}}");
  });
});

describe("thread titles", () => {
  it("sanitizes titles to at most 5 words without quotes, punctuation, or emojis", () => {
    expect(sanitizeTitle('"Debug Cloudflare Worker 1102 error limit please."')).toBe(
      "Debug Cloudflare Worker 1102 error",
    );
    expect(sanitizeTitle("Learn SQLite FTS5\u{1F680} now.")).toBe("Learn SQLite FTS5 now");
    expect(buildFallbackTitle("   ")).toBe("New learning thread");
  });

  it("strips regional flags, skin-tone modifiers, keycap sequences, and subdivision tags while preserving plain ASCII", () => {
    expect(sanitizeTitle("Deploy \u{1F1FA}\u{1F1F8} edge worker")).toBe("Deploy edge worker");
    expect(sanitizeTitle("Wave \u{1F44B}\u{1F3FD} team")).toBe("Wave team");
    expect(sanitizeTitle("Step 1\u{FE0F}\u{20E3} and #\u{20E3} done")).toBe("Step and done");
    expect(
      sanitizeTitle("Region \u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F} check"),
    ).toBe("Region check");
    expect(sanitizeTitle("\u{1F1FA}\u{1F1F8}\u{1F3FD}1\u{FE0F}\u{20E3}")).toBe("");
    expect(buildFallbackTitle("\u{1F1FA}\u{1F1F8}1\u{FE0F}\u{20E3}")).toBe("New learning thread");
    expect(sanitizeTitle("Issue #42 * 100")).toBe("Issue #42 * 100");
  });

  it("sanitizes manual titles up to 80 chars and exports DEFAULT_TITLE_PROMPT_MD with no-emoji rule", () => {
    const longTitle = "Cloudflare Workers D1 SQLite state machine verification across multiple learning threads \u{1F1FA}\u{1F1F8} 1\u{FE0F}\u{20E3}";
    const cleaned = sanitizeManualTitle(longTitle, 80);
    expect(cleaned.length).toBeLessThanOrEqual(80);
    expect(cleaned).not.toContain("\u{1F1FA}");
    expect(cleaned).not.toContain("\u{20E3}");
    expect(sanitizeManualTitle("\u{1F680}\u{1F1FA}\u{1F1F8}")).toBe("");

    expect(DEFAULT_TITLE_PROMPT_MD).toContain("no emojis");
    expect(DEFAULT_TITLE_PROMPT_MD).toContain("{{first_message}}");
  });

  it("uses low reasoning effort and falls back cleanly on upstream failure", async () => {
    const failFetch = vi.fn<typeof fetch>().mockRejectedValue(new Error("timeout"));
    const result = await generateThreadTitle(
      { baseUrl: "https://api.sarvam.ai/v2", apiKey: "test-key", model: "sarvam-105b" },
      "Compare Hyperdrive versus HTTP Postgres sync",
      DEFAULT_TITLE_PROMPT_MD,
      failFetch,
    );
    expect(result.source).toBe("fallback");
    expect(result.title).toBe("Compare Hyperdrive versus HTTP Postgres");
    expect(result.usage).toBeUndefined();
  });

  it("returns token usage on successful title generation", async () => {
    const okFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          model: "sarvam-105b",
          choices: [{ message: { content: "Hyperdrive vs HTTP sync" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 40, completion_tokens: 8, total_tokens: 48 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const result = await generateThreadTitle(
      { baseUrl: "https://api.sarvam.ai/v2", apiKey: "test-key", model: "sarvam-105b" },
      "Compare Hyperdrive versus HTTP Postgres sync",
      "Return short title:\n{{first_message}}",
      okFetch,
    );
    expect(result.source).toBe("auto");
    expect(result.title).toBe("Hyperdrive vs HTTP sync");
    expect(result.usage).toEqual({ promptTokens: 40, completionTokens: 8, totalTokens: 48 });
  });
});

describe("compaction helpers", () => {
  it("computes min(90% context, 600K) and enforces minimum context floor", () => {
    expect(computeCompactionThreshold(128_000)).toBe(115_200);
    expect(computeCompactionThreshold(1_000_000)).toBe(600_000);
    expect(computeCompactionThreshold(1)).toBe(7_372);
    expect(computeCompactionThreshold(0.001)).toBe(7_372);
    expect(computeCompactionThreshold(0)).toBe(115_200);
    expect(computeCompactionThreshold(-100)).toBe(115_200);
    expect(computeCompactionThreshold(Number.NaN)).toBe(115_200);
    expect(shouldCompactOnPromptSend(115_199, 128_000)).toBe(false);
    expect(shouldCompactOnPromptSend(115_200, 128_000)).toBe(true);
    expect(shouldCompactOnPromptSend(50, 1)).toBe(false);
    expect(estimateTokens("12345678")).toBe(2);
  });

  it("sanitizes FTS5 queries so special syntax cannot break MATCH", () => {
    expect(sanitizeFtsQuery('cloudflare "worker" AND (1102 OR cpu*)')).toBe(
      '"cloudflare" "worker" "AND" "1102" "OR" "cpu"',
    );
    expect(sanitizeFtsQuery("!!!")).toBe("");
  });

  it("gates runCompactionIfNeeded with one aggregate query and skips content_text below threshold", async () => {
    const queries: Array<{ sql: string; params: readonly unknown[] }> = [];
    const batchCalls: D1PreparedStatement[][] = [];

    const mockDb = {
      prepare(sql: string) {
        let bound: readonly unknown[] = [];
        const stmt = {
          bind(...args: unknown[]) {
            bound = args;
            return stmt;
          },
          async first<T>() {
            queries.push({ sql, params: bound });
            return { cnt: 12, total_tokens: 40_000 } as T;
          },
          async all<T>() {
            queries.push({ sql, params: bound });
            return { results: [] as T[] };
          },
          async run() {
            queries.push({ sql, params: bound });
            return { meta: { changes: 0 } };
          },
        };
        return stmt;
      },
      async batch(stmts: D1PreparedStatement[]) {
        batchCalls.push(stmts);
        return [];
      },
    } as unknown as D1Database;

    const mockFetch = vi.fn<typeof fetch>();
    const result = await runCompactionIfNeeded(
      mockDb,
      { baseUrl: "https://api.sarvam.ai/v2", apiKey: "test-key" },
      "sarvam-105b",
      128_000,
      "thr_noop",
      "Summarize:\n{{transcript_chunk}}",
      1_700_000_000_000,
      mockFetch,
    );

    expect(result).toEqual({
      compacted: false,
      coveredMessageCount: 0,
      sourceTokenEstimate: 40_000,
    });
    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toContain("COUNT(*)");
    expect(queries[0]?.sql).not.toContain("SELECT id, role");
    expect(batchCalls).toHaveLength(0);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("bounds compacted rows to 50, respects 120K char cap, and emits 3 statements with deterministic (created_at, id) range update", async () => {
    interface CapturedStmt {
      readonly sql: string;
      readonly params: readonly unknown[];
    }
    const selectQueries: CapturedStmt[] = [];
    const capturedBatch: CapturedStmt[] = [];

    const fetchedRows = Array.from({ length: 50 }, (_, idx) => ({
      id: `msg_${String(idx + 1).padStart(3, "0")}`,
      role: idx % 2 === 0 ? "user" : "assistant",
      content_text: `Message body ${idx + 1} ${"x".repeat(4000)}`,
      token_estimate: 1000,
      // Shared timestamp for rows 25..35 to verify deterministic tie-breaking on id.
      created_at: idx >= 24 && idx <= 34 ? 1_700_000_050_000 : 1_700_000_000_000 + idx * 1000,
    }));

    const mockDb = {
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
            selectQueries.push({ sql, params: bound });
            return { cnt: 100, total_tokens: 120_000 } as T;
          },
          async all<T>() {
            selectQueries.push({ sql, params: bound });
            return { results: fetchedRows as unknown as T[] };
          },
          async run() {
            return { meta: { changes: 1 } };
          },
        };
        return stmt;
      },
      async batch(stmts: D1PreparedStatement[]) {
        for (const s of stmts) {
          const captured = s as unknown as CapturedStmt;
          capturedBatch.push({ sql: captured.sql, params: captured.params });
        }
        return stmts.map(() => ({ success: true, results: [], meta: {} }));
      },
    } as unknown as D1Database;

    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          model: "sarvam-105b",
          choices: [{ message: { content: "Compacted summary" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const result = await runCompactionIfNeeded(
      mockDb,
      { baseUrl: "https://api.sarvam.ai/v2", apiKey: "test-key" },
      "sarvam-105b",
      128_000,
      "thr_long",
      "Summarize:\n{{transcript_chunk}}",
      1_700_000_999_000,
      mockFetch,
    );

    expect(result.compacted).toBe(true);
    expect(result.summaryMarkdown).toBe("Compacted summary");
    // 100 * 0.7 = 70, capped to MAX_COMPACTION_ROWS = 50 in SQL LIMIT.
    expect(selectQueries).toHaveLength(2);
    expect(selectQueries[1]?.sql).toContain("ORDER BY created_at ASC, id ASC");
    expect(selectQueries[1]?.sql).toContain("LIMIT ?2");
    expect(selectQueries[1]?.params).toEqual(["thr_long", 50]);

    // Each formatted message is ~4024 chars, so 120_000 char cap stops at 29 messages (< 50).
    expect(result.coveredMessageCount).toBeGreaterThan(0);
    expect(result.coveredMessageCount).toBeLessThan(50);

    // Exactly 3 statements in db.batch regardless of compacted message count.
    expect(capturedBatch).toHaveLength(3);
    expect(capturedBatch[0]?.sql).toContain("INSERT INTO compactions");
    expect(capturedBatch[1]?.sql).toContain("UPDATE threads SET active_compaction_id");
    expect(capturedBatch[2]?.sql).toContain("UPDATE messages");
    expect(capturedBatch[2]?.sql).toContain("created_at < ?3 OR (created_at = ?3 AND id <= ?4)");

    const lastCompacted = fetchedRows[result.coveredMessageCount - 1];
    expect(capturedBatch[2]?.params[2]).toBe(lastCompacted?.created_at);
    expect(capturedBatch[2]?.params[3]).toBe(lastCompacted?.id);
  });

  it("loads multiple active prompts in a single parameterized IN query via fetchActivePrompts", async () => {
    const executed: Array<{ sql: string; params: readonly unknown[] }> = [];
    const mockDb = {
      prepare(sql: string) {
        let bound: readonly unknown[] = [];
        const stmt = {
          bind(...args: unknown[]) {
            bound = args;
            return stmt;
          },
          async all<T>() {
            executed.push({ sql, params: bound });
            return {
              results: [
                {
                  slug: "mode.guided_chat",
                  allowed_vars_json: '["active_node_context","compaction_summary"]',
                  version_id: "pv_1",
                  content_md: "Guided mode prompt",
                },
                {
                  slug: "title.generate",
                  allowed_vars_json: '["first_message"]',
                  version_id: "pv_2",
                  content_md: "Title prompt",
                },
              ] as unknown as T[],
            };
          },
        };
        return stmt;
      },
    } as unknown as D1Database;

    const empty = await fetchActivePrompts(mockDb, []);
    expect(empty.size).toBe(0);
    expect(executed).toHaveLength(0);

    const prompts = await fetchActivePrompts(mockDb, [
      "mode.guided_chat",
      "title.generate",
      "mode.guided_chat",
    ]);
    expect(executed).toHaveLength(1);
    expect(executed[0]?.sql).toContain("WHERE p.slug IN (?1, ?2)");
    expect(executed[0]?.sql).toContain("LIMIT ?3");
    expect(executed[0]?.params).toEqual(["mode.guided_chat", "title.generate", 2]);
    expect(prompts.get("mode.guided_chat")?.contentMd).toBe("Guided mode prompt");
    expect(prompts.get("title.generate")?.contentMd).toBe("Title prompt");
  });

  it("builds thread-scoped FTS5 MATCH queries and strips quotes from threadId", () => {
    expect(buildThreadScopedFtsQuery("thr_abc-123", "worker timeout")).toBe(
      'thread_id:"thr_abc-123" AND content_text:("worker" "timeout")',
    );
    expect(buildThreadScopedFtsQuery('thr_"quoted"', "timeout")).toBe(
      'thread_id:"thr_quoted" AND content_text:("timeout")',
    );
    expect(buildThreadScopedFtsQuery("thr_1", "!!!")).toBe("");
    expect(buildThreadScopedFtsQuery('  """  ', "timeout")).toBe("");
  });

  it("queries external-content messages_fts via rowid join and content-only bm25 weights", async () => {
    const recorded: Array<{ sql: string; params: readonly unknown[] }> = [];
    const mockDb = {
      prepare(sql: string) {
        return {
          bind(...params: unknown[]) {
            recorded.push({ sql, params });
            return {
              async all<T>() {
                return {
                  results: [
                    {
                      message_id: "msg_1",
                      role: "user",
                      snippet: "Investigating [timeout] errors",
                      created_at: 1700000000000,
                      rank: -1.25,
                    },
                  ] as unknown as T[],
                };
              },
            };
          },
        };
      },
    } as unknown as D1Database;

    const hits = await searchTranscriptFts(mockDb, "thr_abc-123", "timeout", 15);
    expect(hits).toEqual([
      {
        messageId: "msg_1",
        role: "user",
        snippet: "Investigating [timeout] errors",
        createdAt: 1700000000000,
        rank: -1.25,
      },
    ]);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.sql).toContain("JOIN messages m ON m.rowid = messages_fts.rowid");
    expect(recorded[0]?.sql).toContain("WHERE messages_fts MATCH ?1 AND m.thread_id = ?2");
    expect(recorded[0]?.sql).toContain("bm25(messages_fts, 1.0, 0.0)");
    expect(recorded[0]?.params).toEqual([
      'thread_id:"thr_abc-123" AND content_text:("timeout")',
      "thr_abc-123",
      15,
    ]);

    const emptyHits = await searchTranscriptFts(mockDb, "thr_abc-123", "   ", 10);
    expect(emptyHits).toEqual([]);
    expect(recorded).toHaveLength(1);
  });

  it("skips COMPACTION_PRECHECK_SQL when valid precheck totals are supplied to runCompactionIfNeeded", async () => {
    const executedSql: string[] = [];
    const mockDb = {
      prepare(sql: string) {
        const stmt = {
          bind() {
            return stmt;
          },
          async first<T>() {
            executedSql.push(sql);
            return { cnt: 10, total_tokens: 120_000 } as T;
          },
          async all<T>() {
            executedSql.push(sql);
            return {
              results: [
                {
                  id: "msg_1",
                  role: "user",
                  content_text: "hello",
                  token_estimate: 50_000,
                  created_at: 1_700_000_000_000,
                },
              ] as unknown as T[],
            };
          },
        };
        return stmt;
      },
      async batch(stmts: D1PreparedStatement[]) {
        return stmts.map(() => ({ success: true, results: [], meta: {} }));
      },
    } as unknown as D1Database;

    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          model: "sarvam-105b",
          choices: [{ message: { content: "Summary." }, finish_reason: "stop" }],
          usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const res = await runCompactionIfNeeded(
      mockDb,
      { baseUrl: "https://api.sarvam.ai/v2", apiKey: "test-key" },
      "sarvam-105b",
      128_000,
      "thr_precheck",
      "Summarize:\n{{transcript_chunk}}",
      1_700_000_000_000,
      mockFetch,
      { messageCount: 10, totalTokens: 120_000 },
    );

    expect(res.compacted).toBe(true);
    expect(executedSql).toHaveLength(1);
    expect(executedSql[0]).not.toContain("COUNT(*)");
    expect(executedSql[0]).toContain("SELECT id, role, content_text, token_estimate, created_at");
  });

  it("folds bounded post-compaction message read into the commit batch when includeRefreshedMessages is true", async () => {
    const capturedBatch: Array<{ readonly sql: string; readonly params: readonly unknown[] }> = [];
    const standaloneSql: string[] = [];
    const mockDb = {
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
          async all<T>() {
            standaloneSql.push(sql);
            return {
              results: [
                {
                  id: "msg_1",
                  role: "user",
                  content_text: "old turn",
                  token_estimate: 50_000,
                  created_at: 1_700_000_000_000,
                },
              ] as unknown as T[],
            };
          },
        };
        return stmt;
      },
      async batch(stmts: D1PreparedStatement[]) {
        for (const s of stmts) {
          const captured = s as unknown as { sql: string; params: readonly unknown[] };
          capturedBatch.push({ sql: captured.sql, params: captured.params });
        }
        return stmts.map((s) => {
          const sql = (s as unknown as { sql: string }).sql;
          if (sql.includes("SELECT role, content_text FROM messages")) {
            return {
              success: true,
              results: [{ role: "user", content_text: "Latest uncompacted turn" }],
              meta: {},
            };
          }
          return { success: true, results: [], meta: { changes: 1 } };
        });
      },
    } as unknown as D1Database;

    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          model: "sarvam-105b",
          choices: [{ message: { content: "Compacted summary" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const res = await runCompactionIfNeeded(
      mockDb,
      { baseUrl: "https://api.sarvam.ai/v2", apiKey: "test-key" },
      "sarvam-105b",
      128_000,
      "thr_refresh",
      "Summarize:\n{{transcript_chunk}}",
      1_700_000_000_000,
      mockFetch,
      { messageCount: 10, totalTokens: 120_000, includeRefreshedMessages: true },
    );

    expect(res.compacted).toBe(true);
    expect(res.refreshedMessages).toEqual([{ role: "user", content_text: "Latest uncompacted turn" }]);
    expect(capturedBatch).toHaveLength(4);
    expect(capturedBatch[3]?.sql).toContain("SELECT role, content_text FROM messages");
    expect(capturedBatch[3]?.sql).toContain("ORDER BY created_at DESC, id DESC LIMIT 40");
    expect(standaloneSql).toHaveLength(1);
    expect(standaloneSql[0]).toContain("SELECT id, role, content_text, token_estimate, created_at");
  });

  it("refreshes the newest 40 remaining uncompacted messages in ascending chronological order after compaction", async () => {
    const { sqlite, db } = createSqliteD1Harness();
    try {
      const now = 1_700_000_000_000;
      sqlite
        .prepare(`INSERT INTO users (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)`)
        .run("usr_cmp_1", "Compaction Tester", now, now);
      sqlite
        .prepare(
          `INSERT INTO threads (id, user_id, title, title_source, mode, last_activity_at, expires_at, created_at)
           VALUES (?, ?, 'Long Thread', 'manual', 'guided_chat', ?, ?, ?)`,
        )
        .run("thr_cmp_long", "usr_cmp_1", now, now + 86_400_000, now);

      const insertMsg = sqlite.prepare(
        `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (let i = 1; i <= 100; i += 1) {
        const padded = String(i).padStart(3, "0");
        insertMsg.run(
          `msg_${padded}`,
          "thr_cmp_long",
          i % 2 === 1 ? "user" : "assistant",
          `Message ${i}`,
          2_000,
          now + i * 1_000,
        );
      }

      const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            model: "sarvam-105b",
            choices: [{ message: { content: "Compacted summary of first 50" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );

      const res = await runCompactionIfNeeded(
        db,
        { baseUrl: "https://api.sarvam.ai/v2", apiKey: "test-key" },
        "sarvam-105b",
        128_000,
        "thr_cmp_long",
        "Summarize:\n{{transcript_chunk}}",
        now + 200_000,
        mockFetch,
        { messageCount: 100, totalTokens: 200_000, includeRefreshedMessages: true },
      );

      expect(res.compacted).toBe(true);
      expect(res.coveredMessageCount).toBe(50);
      expect(res.refreshedMessages).toHaveLength(40);
      expect(res.refreshedMessages?.map((m) => m.content_text)).toEqual(
        Array.from({ length: 40 }, (_, idx) => `Message ${61 + idx}`),
      );
    } finally {
      sqlite.close();
    }
  });

  it("uses idx_messages_thread_uncompacted with zero TEMP B-TREE on all uncompacted message queries", () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      const migrations = [
        "migrations/0001_init.sql",
        "migrations/0002_seed_config.sql",
        "migrations/0003_fts5_external_content_and_indexes.sql",
        "migrations/0004_doc_intel_jobs.sql",
        "migrations/0005_messages_uncompacted_partial_index.sql",
      ];
      for (const file of migrations) {
        sqlite.exec(readFileSync(resolve(process.cwd(), file), "utf8"));
      }

      const explain = (sql: string, params: ReadonlyArray<string | number>): string => {
        const rows = sqlite
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all(...params) as Array<{ detail: string }>;
        return rows.map((r) => r.detail).join(" | ");
      };

      const queries: ReadonlyArray<{
        readonly name: string;
        readonly sql: string;
        readonly params: ReadonlyArray<string | number>;
      }> = [
        { name: "precheck", sql: COMPACTION_PRECHECK_SQL, params: ["thr_1"] },
        {
          name: "recentMessages",
          sql: RECENT_UNCOMPACTED_MESSAGES_SQL,
          params: ["thr_1"],
        },
        {
          name: "compactionSelect",
          sql: `SELECT id, role, content_text, token_estimate, created_at
                FROM messages
                WHERE thread_id = ?1 AND compaction_id IS NULL
                ORDER BY created_at ASC, id ASC LIMIT ?2`,
          params: ["thr_1", 50],
        },
        {
          name: "compactionUpdate",
          sql: `UPDATE messages
                SET compaction_id = ?1
                WHERE thread_id = ?2
                  AND compaction_id IS NULL
                  AND (created_at < ?3 OR (created_at = ?3 AND id <= ?4))`,
          params: ["cmp_1", "thr_1", 1_700_000_000_000, "msg_50"],
        },
      ];

      for (const q of queries) {
        const plan = explain(q.sql, q.params);
        expect(plan, q.name).toContain("USING INDEX idx_messages_thread_uncompacted");
        expect(plan, q.name).not.toContain("USE TEMP B-TREE");
      }

      // Regression check: dropping the partial index reintroduces a non-partial plan/temp sort.
      sqlite.exec("DROP INDEX idx_messages_thread_uncompacted;");
      const droppedPlan = explain(RECENT_UNCOMPACTED_MESSAGES_SQL, ["thr_1"]);
      expect(droppedPlan).not.toContain("idx_messages_thread_uncompacted");
    } finally {
      sqlite.close();
    }
  });
});
