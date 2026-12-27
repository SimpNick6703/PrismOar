import { describe, expect, it } from "vitest";
import type { ApiEnvelope } from "../../src/shared/api-envelope.js";
import worker from "../../src/worker/index.js";

interface MockMessage {
  readonly id: string;
  readonly thread_id: string;
  readonly role: "user" | "assistant";
  readonly content_text: string;
  readonly token_estimate: number;
  readonly compaction_id: string | null;
  readonly created_at: number;
}

interface MockCompaction {
  readonly id: string;
  readonly summary_markdown: string;
  readonly covered_message_count: number;
  readonly model_used: string;
  readonly created_at: number;
}

interface MockThread {
  readonly id: string;
  readonly user_id: string;
  readonly title: string;
  readonly title_source: string;
  readonly mode: string;
  readonly starter_id: string | null;
  readonly graph_state_json: string | null;
  readonly active_compaction_id: string | null;
  readonly last_export_hash: string | null;
  readonly last_activity_at: number;
  readonly expires_at: number;
  readonly created_at: number;
}

function createThreadDetailMockDb(params: {
  readonly thread: MockThread | null;
  readonly compaction?: MockCompaction | null;
  readonly messages: readonly MockMessage[];
}) {
  let postSessionStandaloneCalls = 0;
  let postSessionBatchCalls = 0;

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
              token_hash: "tok_detail_1",
              user_id: "usr_owner_1",
              csrf_hash: "csrf_hash_1",
              preview_role: null,
              expires_at: Date.now() + 60_000,
              display_name: "Learner",
              avatar_url: null,
              is_admin: 0,
            } as unknown as T;
          }
          postSessionStandaloneCalls += 1;
          return null;
        },
        async all<T>() {
          postSessionStandaloneCalls += 1;
          return { results: [] as T[] };
        },
        async run() {
          postSessionStandaloneCalls += 1;
          return { meta: { changes: 0 } };
        },
      };
      return stmt;
    },
    async batch(stmts: D1PreparedStatement[]) {
      postSessionBatchCalls += 1;
      return stmts.map((rawStmt) => {
        const s = rawStmt as unknown as { sql: string; params: readonly unknown[] };
        if (s.sql.includes("FROM threads t")) {
          const [reqThreadId, reqUserId, reqNow] = s.params;
          const t = params.thread;
          const matched =
            t !== null &&
            t.id === reqThreadId &&
            t.user_id === reqUserId &&
            t.expires_at > Number(reqNow);
          if (!matched || t === null) {
            return { success: true, results: [], meta: {} };
          }
          const comp =
            t.active_compaction_id !== null &&
            params.compaction !== undefined &&
            params.compaction !== null &&
            params.compaction.id === t.active_compaction_id
              ? params.compaction
              : null;
          return {
            success: true,
            results: [
              {
                ...t,
                compaction_id: comp?.id ?? null,
                compaction_summary_markdown: comp?.summary_markdown ?? null,
                compaction_covered_message_count: comp?.covered_message_count ?? null,
                compaction_model_used: comp?.model_used ?? null,
                compaction_created_at: comp?.created_at ?? null,
              },
            ],
            meta: {},
          };
        }

        if (s.sql.includes("FROM messages")) {
          const reqThreadId = String(s.params[0] ?? "");
          const filterUncompacted = s.sql.includes("compaction_id IS NULL");
          const hasBefore = s.sql.includes("created_at < ?2");
          const beforeTs = hasBefore ? Number(s.params[1]) : null;
          const beforeId = hasBefore ? String(s.params[2]) : null;
          const limit = Number(hasBefore ? s.params[3] : s.params[1]);

          const filtered = params.messages
            .filter((m) => m.thread_id === reqThreadId)
            .filter((m) => (!filterUncompacted ? true : m.compaction_id === null))
            .filter((m) => {
              if (beforeTs === null || beforeId === null) {
                return true;
              }
              return m.created_at < beforeTs || (m.created_at === beforeTs && m.id < beforeId);
            })
            .sort((a, b) => {
              if (b.created_at !== a.created_at) {
                return b.created_at - a.created_at;
              }
              return b.id.localeCompare(a.id);
            })
            .slice(0, limit);

          return { success: true, results: filtered, meta: {} };
        }

        return { success: true, results: [], meta: {} };
      });
    },
  } as unknown as D1Database;

  return {
    db,
    getPostSessionStandaloneCalls: () => postSessionStandaloneCalls,
    getPostSessionBatchCalls: () => postSessionBatchCalls,
  };
}

function makeRequest(path: string): Request {
  return new Request(`https://prismoar.example.com${path}`, {
    method: "GET",
    headers: {
      Origin: "https://prismoar.example.com",
      Cookie: "__Host-session=session_token_detail_0123456789abcdef",
    },
  });
}

function makeEnv(db: D1Database) {
  return {
    APP_ORIGIN: "https://prismoar.example.com",
    ENVIRONMENT: "production",
    DB: db,
  };
}

describe("GET /api/threads/:id D1 batching and cursor pagination", () => {
  it("executes 1 post-auth D1 batch wave for compacted threads with exact JSON parity", async () => {
    const now = Date.now();
    const mock = createThreadDetailMockDb({
      thread: {
        id: "thr_cmp_1",
        user_id: "usr_owner_1",
        title: "Compacted Thread",
        title_source: "auto",
        mode: "guided_chat",
        starter_id: null,
        graph_state_json: null,
        active_compaction_id: "cmp_1",
        last_export_hash: null,
        last_activity_at: now - 1000,
        expires_at: now + 86_400_000,
        created_at: now - 10_000,
      },
      compaction: {
        id: "cmp_1",
        summary_markdown: "## Earlier Summary\n- Covered basics",
        covered_message_count: 12,
        model_used: "sarvam-105b",
        created_at: now - 5_000,
      },
      messages: [
        {
          id: "m_compacted",
          thread_id: "thr_cmp_1",
          role: "user",
          content_text: "Old compacted prompt",
          token_estimate: 5,
          compaction_id: "cmp_1",
          created_at: now - 8_000,
        },
        {
          id: "m_active_1",
          thread_id: "thr_cmp_1",
          role: "user",
          content_text: "Active question",
          token_estimate: 5,
          compaction_id: null,
          created_at: now - 2_000,
        },
        {
          id: "m_active_2",
          thread_id: "thr_cmp_1",
          role: "assistant",
          content_text: "Active answer",
          token_estimate: 8,
          compaction_id: null,
          created_at: now - 1_000,
        },
      ],
    });

    const res = await worker.fetch(makeRequest("/api/threads/thr_cmp_1"), makeEnv(mock.db));
    expect(res.status).toBe(200);
    expect(mock.getPostSessionBatchCalls()).toBe(1);
    expect(mock.getPostSessionStandaloneCalls()).toBe(0);

    const body = (await res.json()) as ApiEnvelope<{
      thread: { id: string; title: string };
      compaction: {
        id: string;
        summary_markdown: string;
        covered_message_count: number;
        model_used: string;
        created_at: number;
      } | null;
      messages: Array<{ id: string; contentText: string; compactionId: string | null }>;
      pagination: { hasMore: boolean; nextBefore: string | null };
    }>;

    expect(body.data?.thread.id).toBe("thr_cmp_1");
    expect(body.data?.compaction).toEqual({
      id: "cmp_1",
      summary_markdown: "## Earlier Summary\n- Covered basics",
      covered_message_count: 12,
      model_used: "sarvam-105b",
      created_at: now - 5_000,
    });
    expect(body.data?.messages.map((m) => m.id)).toEqual(["m_active_1", "m_active_2"]);
    expect(body.data?.pagination).toEqual({ hasMore: false, nextBefore: null });

    // includeCompacted=true includes compacted rows as well.
    const fullRes = await worker.fetch(
      makeRequest("/api/threads/thr_cmp_1?includeCompacted=true"),
      makeEnv(mock.db),
    );
    expect(fullRes.status).toBe(200);
    const fullBody = (await fullRes.json()) as ApiEnvelope<{
      messages: Array<{ id: string }>;
    }>;
    expect(fullBody.data?.messages.map((m) => m.id)).toEqual([
      "m_compacted",
      "m_active_1",
      "m_active_2",
    ]);
  });

  it("returns compaction=null in 1 post-auth wave for uncompacted threads and isolates 404 threads", async () => {
    const now = Date.now();
    const uncompacted = createThreadDetailMockDb({
      thread: {
        id: "thr_plain",
        user_id: "usr_owner_1",
        title: "Plain Thread",
        title_source: "manual",
        mode: "diagnose",
        starter_id: null,
        graph_state_json: null,
        active_compaction_id: null,
        last_export_hash: null,
        last_activity_at: now - 500,
        expires_at: now + 86_400_000,
        created_at: now - 1000,
      },
      messages: [],
    });

    const okRes = await worker.fetch(makeRequest("/api/threads/thr_plain"), makeEnv(uncompacted.db));
    expect(okRes.status).toBe(200);
    expect(uncompacted.getPostSessionBatchCalls()).toBe(1);
    expect(uncompacted.getPostSessionStandaloneCalls()).toBe(0);
    const okBody = (await okRes.json()) as ApiEnvelope<{ compaction: null; messages: unknown[] }>;
    expect(okBody.data?.compaction).toBeNull();
    expect(okBody.data?.messages).toEqual([]);

    // Expired or other-user thread returns 404 without leaking messages.
    const otherUser = createThreadDetailMockDb({
      thread: {
        id: "thr_other",
        user_id: "usr_someone_else",
        title: "Secret Thread",
        title_source: "manual",
        mode: "diagnose",
        starter_id: null,
        graph_state_json: null,
        active_compaction_id: null,
        last_export_hash: null,
        last_activity_at: now - 500,
        expires_at: now + 86_400_000,
        created_at: now - 1000,
      },
      messages: [
        {
          id: "m_secret",
          thread_id: "thr_other",
          role: "user",
          content_text: "Confidential",
          token_estimate: 4,
          compaction_id: null,
          created_at: now - 100,
        },
      ],
    });
    const notFoundRes = await worker.fetch(
      makeRequest("/api/threads/thr_other"),
      makeEnv(otherUser.db),
    );
    expect(notFoundRes.status).toBe(404);
    expect(otherUser.getPostSessionBatchCalls()).toBe(1);
    expect(otherUser.getPostSessionStandaloneCalls()).toBe(0);
    const notFoundText = await notFoundRes.text();
    expect(notFoundText).toContain("THREAD_NOT_FOUND");
    expect(notFoundText).not.toContain("Confidential");
  });

  it("paginates >200-message threads newest-first with deterministic tie-breaking on equal timestamps", async () => {
    const now = Date.now();
    const baseTs = now - 500_000;
    const messages: MockMessage[] = [];
    for (let i = 1; i <= 210; i += 1) {
      // Create intentional timestamp collisions every 3 messages.
      const ts = baseTs + Math.floor((i - 1) / 3) * 1000;
      messages.push({
        id: `msg_${String(i).padStart(4, "0")}`,
        thread_id: "thr_long",
        role: i % 2 === 1 ? "user" : "assistant",
        content_text: `Message ${i}`,
        token_estimate: 5,
        compaction_id: null,
        created_at: ts,
      });
    }

    const mock = createThreadDetailMockDb({
      thread: {
        id: "thr_long",
        user_id: "usr_owner_1",
        title: "Long Thread",
        title_source: "auto",
        mode: "guided_chat",
        starter_id: null,
        graph_state_json: null,
        active_compaction_id: null,
        last_export_hash: null,
        last_activity_at: now,
        expires_at: now + 86_400_000,
        created_at: baseTs,
      },
      messages,
    });

    // Default page returns newest 50 in ascending chronological order.
    const collectedIds: string[] = [];
    let cursor: string | null = null;
    let pages = 0;

    do {
      const qs = cursor === null ? "" : `?before=${encodeURIComponent(cursor)}&limit=50`;
      const res = await worker.fetch(makeRequest(`/api/threads/thr_long${qs}`), makeEnv(mock.db));
      expect(res.status).toBe(200);
      const body = (await res.json()) as ApiEnvelope<{
        messages: Array<{ id: string; createdAt: number }>;
        pagination: { hasMore: boolean; nextBefore: string | null };
      }>;
      const pageMsgs = body.data?.messages ?? [];
      if (pages === 0) {
        expect(pageMsgs).toHaveLength(50);
        expect(pageMsgs[0]?.id).toBe("msg_0161");
        expect(pageMsgs[49]?.id).toBe("msg_0210");
      }
      // Prepend older page to reconstruct full chronological order.
      collectedIds.unshift(...pageMsgs.map((m) => m.id));
      cursor = body.data?.pagination.nextBefore ?? null;
      pages += 1;
      expect(pages).toBeLessThanOrEqual(6);
    } while (cursor !== null);

    expect(pages).toBe(5);
    expect(collectedIds).toHaveLength(210);
    expect(new Set(collectedIds).size).toBe(210);
    expect(collectedIds[0]).toBe("msg_0001");
    expect(collectedIds[209]).toBe("msg_0210");
  });

  it("rejects malformed before cursor with HTTP 400 and clamps limit to 1..100", async () => {
    const now = Date.now();
    const mock = createThreadDetailMockDb({
      thread: {
        id: "thr_clamp",
        user_id: "usr_owner_1",
        title: "Clamp Test",
        title_source: "auto",
        mode: "guided_chat",
        starter_id: null,
        graph_state_json: null,
        active_compaction_id: null,
        last_export_hash: null,
        last_activity_at: now,
        expires_at: now + 86_400_000,
        created_at: now - 10_000,
      },
      messages: [
        {
          id: "m1",
          thread_id: "thr_clamp",
          role: "user",
          content_text: "One",
          token_estimate: 2,
          compaction_id: null,
          created_at: now - 2000,
        },
        {
          id: "m2",
          thread_id: "thr_clamp",
          role: "assistant",
          content_text: "Two",
          token_estimate: 2,
          compaction_id: null,
          created_at: now - 1000,
        },
      ],
    });

    const badCursorRes = await worker.fetch(
      makeRequest("/api/threads/thr_clamp?before=invalid_cursor"),
      makeEnv(mock.db),
    );
    expect(badCursorRes.status).toBe(400);
    expect(mock.getPostSessionBatchCalls()).toBe(0);

    const clampedRes = await worker.fetch(
      makeRequest("/api/threads/thr_clamp?limit=0"),
      makeEnv(mock.db),
    );
    expect(clampedRes.status).toBe(200);
    const clampedBody = (await clampedRes.json()) as ApiEnvelope<{
      messages: Array<{ id: string }>;
      pagination: { hasMore: boolean; nextBefore: string | null };
    }>;
    expect(clampedBody.data?.messages.map((m) => m.id)).toEqual(["m2"]);
    expect(clampedBody.data?.pagination.hasMore).toBe(true);
  });
});
