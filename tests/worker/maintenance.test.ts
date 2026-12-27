import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PostgresHttpSink,
  type WalOutboxRow,
} from "../../src/worker/archive/archive-sink.js";
import { encryptWithAad } from "../../src/worker/crypto.js";
import worker from "../../src/worker/index.js";
import {
  computeBackoffMs,
  expireExportedRepos,
  expireTransientRecords,
  flushAgedSyncedRows,
} from "../../src/worker/maintenance.js";
import { createSqliteD1Harness } from "./helpers/sqlite-d1.js";

const TEST_ENC_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

interface MockScheduledDbState {
  readonly settings: Map<string, string>;
  readonly secrets: Map<string, { ciphertext: string; iv: string }>;
  readonly walOutbox: Array<{
    seq: number;
    table_name: string;
    row_pk: string;
    op: "UPSERT" | "DELETE";
    payload_json: string;
    created_at: number;
    synced_at: number | null;
    sync_attempts: number;
    last_error: string | null;
  }>;
  syncState: {
    last_synced_seq: number;
    last_success_at: number | null;
    last_attempt_at: number | null;
    last_error: string | null;
  };
}

function createScheduledMockDb(state: MockScheduledDbState): D1Database {
  const executeStatement = async (
    sql: string,
    params: readonly unknown[],
  ): Promise<{ results: unknown[]; meta: { changes: number } }> => {
    const normalized = sql.replace(/\s+/g, " ").trim();
    if (normalized.startsWith("SELECT value_json FROM app_settings WHERE key =")) {
      const key = String(params[0] ?? "");
      const valueJson = state.settings.get(key);
      return {
        results: valueJson !== undefined ? [{ value_json: valueJson }] : [],
        meta: { changes: 0 },
      };
    }
    if (normalized.startsWith("SELECT ciphertext, iv FROM encrypted_secrets WHERE key =")) {
      const key = String(params[0] ?? "");
      const row = state.secrets.get(key);
      return {
        results: row !== undefined ? [row] : [],
        meta: { changes: 0 },
      };
    }
    if (normalized.startsWith("SELECT seq, table_name, row_pk, op, payload_json, created_at FROM wal_outbox")) {
      const limit = Number(params[0] ?? 50);
      const pending = state.walOutbox
        .filter((row) => row.synced_at === null)
        .slice(0, limit);
      return { results: pending, meta: { changes: 0 } };
    }
    if (normalized.startsWith("UPDATE wal_outbox SET synced_at =")) {
      const nowMs = Number(params[0] ?? 0);
      const upToSeq = Number(params[1] ?? 0);
      let changes = 0;
      for (const row of state.walOutbox) {
        if (row.synced_at === null && row.seq <= upToSeq) {
          row.synced_at = nowMs;
          row.last_error = null;
          changes += 1;
        }
      }
      return { results: [], meta: { changes } };
    }
    if (normalized.startsWith("UPDATE wal_outbox SET sync_attempts =")) {
      const errMsg = String(params[0] ?? "");
      const upToSeq = Number(params[1] ?? 0);
      let changes = 0;
      for (const row of state.walOutbox) {
        if (row.synced_at === null && row.seq <= upToSeq) {
          row.sync_attempts += 1;
          row.last_error = errMsg;
          changes += 1;
        }
      }
      return { results: [], meta: { changes } };
    }
    if (normalized.startsWith("UPDATE wal_sync_state SET last_synced_seq =")) {
      const upToSeq = Number(params[0] ?? 0);
      const nowMs = Number(params[1] ?? 0);
      state.syncState = {
        last_synced_seq: Math.max(state.syncState.last_synced_seq, upToSeq),
        last_success_at: nowMs,
        last_attempt_at: nowMs,
        last_error: null,
      };
      return { results: [], meta: { changes: 1 } };
    }
    if (normalized.startsWith("UPDATE wal_sync_state SET last_attempt_at =")) {
      const nowMs = Number(params[0] ?? 0);
      const errMsg = String(params[1] ?? "");
      state.syncState = {
        ...state.syncState,
        last_attempt_at: nowMs,
        last_error: errMsg,
      };
      return { results: [], meta: { changes: 1 } };
    }
    return { results: [], meta: { changes: 0 } };
  };

  interface BoundStmt {
    readonly sql: string;
    readonly params: readonly unknown[];
  }

  const makePrepared = (sql: string, params: readonly unknown[] = []): D1PreparedStatement => {
    const stmt: Record<string, unknown> = {
      sql,
      params,
      bind: (...bound: unknown[]) => makePrepared(sql, bound),
      first: async () => {
        const res = await executeStatement(sql, params);
        return res.results[0] ?? null;
      },
      all: async () => {
        const res = await executeStatement(sql, params);
        return { success: true, results: res.results, meta: res.meta };
      },
      run: async () => {
        const res = await executeStatement(sql, params);
        return { success: true, results: res.results, meta: res.meta };
      },
    };
    return stmt as unknown as D1PreparedStatement;
  };

  return {
    prepare: (sql: string) => makePrepared(sql),
    batch: async (stmts: readonly D1PreparedStatement[]) => {
      const out = [];
      for (const s of stmts) {
        const raw = s as unknown as BoundStmt;
        const res = await executeStatement(raw.sql, raw.params);
        out.push({ success: true, results: res.results, meta: res.meta });
      }
      return out as unknown as D1Result[];
    },
  } as unknown as D1Database;
}

describe("maintenance backoff", () => {
  it("computes exponential retry backoff starting at 5s and capping at 300s", () => {
    expect(computeBackoffMs(0)).toBe(5_000);
    expect(computeBackoffMs(1)).toBe(10_000);
    expect(computeBackoffMs(3)).toBe(40_000);
    expect(computeBackoffMs(20)).toBe(300_000);
  });
});

describe("PostgresHttpSink", () => {
  it("posts unsynced WAL rows with User-Agent, redirect: manual, and bearer auth", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      expect(String(url)).toBe("https://archive.example.com/wal");
      const headers = new Headers(init?.headers);
      expect(headers.get("User-Agent")).toBe("PrismOar/1.0");
      expect(headers.get("Authorization")).toBe("Bearer sink-token");
      expect(init?.redirect).toBe("manual");
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const sink = new PostgresHttpSink(
      { endpointUrl: "https://archive.example.com/wal", authToken: "sink-token" },
      fetchMock,
    );
    const rows: WalOutboxRow[] = [
      {
        seq: 1,
        tableName: "audit_logs",
        rowPk: "aud_1",
        op: "UPSERT",
        payloadJson: '{"id":"aud_1"}',
        createdAt: 1700000000000,
      },
    ];
    const result = await sink.pushBatch(rows);
    expect(result.ok).toBe(true);
    expect(result.syncedUpToSeq).toBe(1);
  });

  it("returns ok: false on upstream outage without throwing", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response("down", { status: 503 }));
    const sink = new PostgresHttpSink(
      { endpointUrl: "https://archive.example.com/wal", authToken: "sink-token" },
      fetchMock,
    );
    const result = await sink.pushBatch([
      {
        seq: 7,
        tableName: "request_logs",
        rowPk: "req_1",
        op: "UPSERT",
        payloadJson: "{}",
        createdAt: 1700000000000,
      },
    ]);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("503");
  });

  it("fails closed without invoking fetch when authToken is missing or blank", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    for (const authToken of [undefined, "", "   "]) {
      const sink = new PostgresHttpSink(
        { endpointUrl: "https://archive.example.com/wal", authToken },
        fetchMock,
      );
      const result = await sink.pushBatch([
        {
          seq: 2,
          tableName: "audit_logs",
          rowPk: "aud_2",
          op: "UPSERT",
          payloadJson: "{}",
          createdAt: 1700000000000,
        },
      ]);
      expect(result.ok).toBe(false);
      expect(result.error).toContain("auth token");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("worker.scheduled WAL archive authentication", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const makeScheduledContext = () => {
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => {
        pending.push(promise);
      },
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;
    const controller = {
      cron: "*/5 * * * *",
      scheduledTime: 1700000000000,
      noRetry: () => {},
    } as unknown as ScheduledController;
    return { ctx, controller, drain: () => Promise.all(pending) };
  };

  it("decrypts postgres_sync.auth_token from encrypted_secrets and attaches Authorization Bearer header", async () => {
    const encrypted = await encryptWithAad(
      "secret-wal-token-from-db",
      TEST_ENC_KEY,
      "postgres_sync.auth_token",
    );
    const state: MockScheduledDbState = {
      settings: new Map<string, string>([
        ["postgres_sync.mode", JSON.stringify("http")],
        ["postgres_sync.http_endpoint", JSON.stringify("https://archive.example.com/wal")],
      ]),
      secrets: new Map([["postgres_sync.auth_token", encrypted]]),
      walOutbox: [
        {
          seq: 10,
          table_name: "audit_logs",
          row_pk: "aud_10",
          op: "UPSERT",
          payload_json: '{"id":"aud_10"}',
          created_at: 1700000000000,
          synced_at: null,
          sync_attempts: 0,
          last_error: null,
        },
      ],
      syncState: { last_synced_seq: 0, last_success_at: null, last_attempt_at: null, last_error: null },
    };

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(String(url)).toBe("https://archive.example.com/wal");
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe("Bearer secret-wal-token-from-db");
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const { ctx, controller, drain } = makeScheduledContext();
    await worker.scheduled(
      controller,
      { DB: createScheduledMockDb(state), CREDENTIAL_ENCRYPTION_KEY: TEST_ENC_KEY },
      ctx,
    );
    await drain();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(state.walOutbox[0]?.synced_at).not.toBeNull();
    expect(state.syncState.last_synced_seq).toBe(10);
  });

  it("falls back to env.POSTGRES_SYNC_AUTH_TOKEN when encrypted_secrets has no token", async () => {
    const state: MockScheduledDbState = {
      settings: new Map<string, string>([
        ["postgres_sync.mode", JSON.stringify("http")],
        ["postgres_sync.http_endpoint", JSON.stringify("https://archive.example.com/wal")],
      ]),
      secrets: new Map(),
      walOutbox: [
        {
          seq: 11,
          table_name: "audit_logs",
          row_pk: "aud_11",
          op: "UPSERT",
          payload_json: '{"id":"aud_11"}',
          created_at: 1700000000000,
          synced_at: null,
          sync_attempts: 0,
          last_error: null,
        },
      ],
      syncState: { last_synced_seq: 0, last_success_at: null, last_attempt_at: null, last_error: null },
    };

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe("Bearer verify-wal-sync-marker-token");
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const { ctx, controller, drain } = makeScheduledContext();
    await worker.scheduled(
      controller,
      {
        DB: createScheduledMockDb(state),
        CREDENTIAL_ENCRYPTION_KEY: TEST_ENC_KEY,
        POSTGRES_SYNC_AUTH_TOKEN: "verify-wal-sync-marker-token",
      },
      ctx,
    );
    await drain();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(state.walOutbox[0]?.synced_at).not.toBeNull();
  });

  it("fails closed without calling fetch when HTTP mode has no auth token configured", async () => {
    const state: MockScheduledDbState = {
      settings: new Map<string, string>([
        ["postgres_sync.mode", JSON.stringify("http")],
        ["postgres_sync.http_endpoint", JSON.stringify("https://archive.example.com/wal")],
      ]),
      secrets: new Map(),
      walOutbox: [
        {
          seq: 12,
          table_name: "audit_logs",
          row_pk: "aud_12",
          op: "UPSERT",
          payload_json: '{"id":"aud_12"}',
          created_at: 1700000000000,
          synced_at: null,
          sync_attempts: 0,
          last_error: null,
        },
      ],
      syncState: { last_synced_seq: 0, last_success_at: null, last_attempt_at: null, last_error: null },
    };

    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const { ctx, controller, drain } = makeScheduledContext();
    await worker.scheduled(
      controller,
      { DB: createScheduledMockDb(state), CREDENTIAL_ENCRYPTION_KEY: TEST_ENC_KEY },
      ctx,
    );
    await drain();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(state.walOutbox[0]?.synced_at).toBeNull();
    expect(state.walOutbox[0]?.sync_attempts).toBe(1);
    expect(state.syncState.last_error).toContain("auth token");
  });
});

describe("expireTransientRecords", () => {
  it("releases expired reservations and decrements credit_balances.reserved_inr idempotently", async () => {
    const harness = createSqliteD1Harness();
    const { sqlite, db } = harness;

    try {
      const now = Date.parse("2026-12-26T12:00:00Z");
    const usageDate = "2026-12-26";
    sqlite
      .prepare(`INSERT INTO users (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)`)
      .run("usr_exp_1", "Expiry User", now, now);
    sqlite
      .prepare(
        `INSERT INTO credit_balances (user_id, usage_date, spent_inr, reserved_inr, updated_at)
         VALUES (?, ?, 0.2, 1.0, ?)`,
      )
      .run("usr_exp_1", usageDate, now);
    // One expired reservation (0.5) and one still-active reservation (0.5).
    sqlite
      .prepare(
        `INSERT INTO credit_reservations (id, user_id, usage_date, estimated_inr, status, expires_at, created_at)
         VALUES (?, ?, ?, ?, 'reserved', ?, ?)`,
      )
      .run("res_expired", "usr_exp_1", usageDate, 0.5, now - 1_000, now - 120_000);
    sqlite
      .prepare(
        `INSERT INTO credit_reservations (id, user_id, usage_date, estimated_inr, status, expires_at, created_at)
         VALUES (?, ?, ?, ?, 'reserved', ?, ?)`,
      )
      .run("res_active", "usr_exp_1", usageDate, 0.5, now + 60_000, now);

    await expireTransientRecords(db, now);

    const expRow = sqlite
      .prepare(`SELECT status FROM credit_reservations WHERE id = 'res_expired'`)
      .get() as { status: string };
    const actRow = sqlite
      .prepare(`SELECT status FROM credit_reservations WHERE id = 'res_active'`)
      .get() as { status: string };
    const balRow = sqlite
      .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = 'usr_exp_1'`)
      .get() as { spent_inr: number; reserved_inr: number };

    expect(expRow.status).toBe("released");
    expect(actRow.status).toBe("reserved");
    expect(balRow.spent_inr).toBeCloseTo(0.2, 4);
    expect(balRow.reserved_inr).toBeCloseTo(0.5, 4);

    // Re-running expireTransientRecords is idempotent and does not double-decrement.
    await expireTransientRecords(db, now);
      const balRowAfter = sqlite
        .prepare(`SELECT reserved_inr FROM credit_balances WHERE user_id = 'usr_exp_1'`)
        .get() as { reserved_inr: number };
      expect(balRowAfter.reserved_inr).toBeCloseTo(0.5, 4);
    } finally {
      harness.close();
    }
  });
});

describe("expired thread cleanup in maintenance", () => {
  it("purges expired threads and cascades messages/FTS5 when postgres_sync.mode is disabled", async () => {
    const testDb = createSqliteD1Harness();
    try {
      const now = Date.now();
      testDb.sqlite
        .prepare(
          `INSERT INTO users (id, display_name, created_at, updated_at)
           VALUES ('usr_1', 'Test User', ?, ?)`,
        )
        .run(now, now);
      testDb.sqlite
        .prepare(
          `INSERT INTO threads (id, user_id, title, title_source, mode, last_activity_at, expires_at, created_at)
           VALUES ('thr_expired', 'usr_1', 'Old thread', 'manual', 'guided_chat', ?, ?, ?)`,
        )
        .run(now - 100_000, now - 60_000, now - 100_000);
      testDb.sqlite
        .prepare(
          `INSERT INTO threads (id, user_id, title, title_source, mode, last_activity_at, expires_at, created_at)
           VALUES ('thr_active', 'usr_1', 'Active thread', 'manual', 'guided_chat', ?, ?, ?)`,
        )
        .run(now, now + 86_400_000, now);
      testDb.sqlite
        .prepare(
          `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
           VALUES ('msg_exp_1', 'thr_expired', 'user', 'retentioncheckmarker secret', 4, ?)`,
        )
        .run(now - 100_000);

      const pendingPromises: Promise<unknown>[] = [];
      const ctx = {
        waitUntil(promise: Promise<unknown>): void {
          pendingPromises.push(promise);
        },
        passThroughOnException(): void {},
        props: {},
      } as unknown as ExecutionContext;
      const controller = {
        cron: "0 * * * *",
        scheduledTime: now,
        noRetry(): void {},
      } as unknown as ScheduledController;

      await worker.scheduled(controller, { DB: testDb.db }, ctx);
      await Promise.all(pendingPromises);

      const remainingThreads = testDb.sqlite
        .prepare(`SELECT id FROM threads ORDER BY id ASC`)
        .all() as Array<{ id: string }>;
      expect(remainingThreads).toEqual([{ id: "thr_active" }]);

      const remainingMsgs = testDb.sqlite
        .prepare(`SELECT id FROM messages WHERE thread_id = 'thr_expired'`)
        .all() as Array<{ id: string }>;
      expect(remainingMsgs).toHaveLength(0);

      const remainingFts = testDb.sqlite
        .prepare(`SELECT message_id FROM messages_fts WHERE thread_id = 'thr_expired'`)
        .all() as Array<{ message_id: string }>;
      expect(remainingFts).toHaveLength(0);
    } finally {
      testDb.close();
    }
  });

  it("preserves unsynced expired threads when postgres_sync.mode is http and deletes only synced ones", async () => {
    const testDb = createSqliteD1Harness();
    try {
      const now = Date.now();
      testDb.sqlite
        .prepare(
          `INSERT INTO users (id, display_name, created_at, updated_at)
           VALUES ('usr_1', 'Test User', ?, ?)`,
        )
        .run(now, now);
      testDb.sqlite
        .prepare(
          `INSERT INTO threads (id, user_id, title, title_source, mode, last_activity_at, expires_at, synced_seq, created_at)
           VALUES ('thr_unsynced', 'usr_1', 'Unsynced', 'manual', 'guided_chat', ?, ?, NULL, ?)`,
        )
        .run(now - 100_000, now - 60_000, now - 100_000);
      testDb.sqlite
        .prepare(
          `INSERT INTO threads (id, user_id, title, title_source, mode, last_activity_at, expires_at, synced_seq, created_at)
           VALUES ('thr_synced', 'usr_1', 'Synced', 'manual', 'guided_chat', ?, ?, 5, ?)`,
        )
        .run(now - 100_000, now - 60_000, now - 100_000);

      // Before WAL sync advances, nothing is deleted in http mode.
      const deletedBeforeSync = await flushAgedSyncedRows(testDb.db, 30, now, "http");
      expect(deletedBeforeSync).toBe(0);

      // Advance last_synced_seq to 5 -> only thr_synced is deleted.
      testDb.sqlite.prepare(`UPDATE wal_sync_state SET last_synced_seq = 5 WHERE id = 1`).run();
      const deletedAfterSync = await flushAgedSyncedRows(testDb.db, 30, now, "http");
      expect(deletedAfterSync).toBe(1);

      const remaining = testDb.sqlite
        .prepare(`SELECT id FROM threads ORDER BY id ASC`)
        .all() as Array<{ id: string }>;
      expect(remaining).toEqual([{ id: "thr_unsynced" }]);
    } finally {
      testDb.close();
    }
  });
});

interface RecordedQuery {
  readonly sql: string;
  readonly params: readonly unknown[];
}

function createMaintenanceMockDb(options: {
  readonly lastSyncedSeq?: number;
  readonly expiredRepos?: readonly string[];
  readonly settings?: Readonly<Record<string, string>>;
  readonly batchChanges?: readonly number[];
}): {
  readonly db: D1Database;
  readonly prepared: RecordedQuery[];
  readonly batches: Array<readonly RecordedQuery[]>;
  readonly runs: RecordedQuery[];
} {
  const prepared: RecordedQuery[] = [];
  const batches: Array<readonly RecordedQuery[]> = [];
  const runs: RecordedQuery[] = [];

  const db = {
    prepare(sql: string) {
      const makeBound = (params: readonly unknown[]) => {
        const entry: RecordedQuery = { sql, params };
        prepared.push(entry);
        return {
          __entry: entry,
          async first<T>() {
            if (sql.includes("FROM wal_sync_state")) {
              return { last_synced_seq: options.lastSyncedSeq ?? 0 } as unknown as T;
            }
            if (sql.includes("FROM app_settings")) {
              const key = String(params[0] ?? "");
              const valueJson = options.settings?.[key];
              if (valueJson === undefined) {
                return null;
              }
              return { value_json: valueJson } as unknown as T;
            }
            return null;
          },
          async all<T>() {
            if (sql.includes("FROM exported_repos")) {
              return {
                results: (options.expiredRepos ?? []).map((repo_name) => ({
                  repo_name,
                })) as unknown as T[],
              };
            }
            return { results: [] as T[] };
          },
          async run() {
            runs.push(entry);
            return { success: true, meta: { changes: 1 } };
          },
        };
      };
      return {
        ...makeBound([]),
        bind(...params: unknown[]) {
          return makeBound(params);
        },
      };
    },
    async batch(statements: ReadonlyArray<{ readonly __entry?: RecordedQuery }>) {
      const entries = statements
        .map((stmt) => stmt.__entry)
        .filter((item): item is RecordedQuery => item !== undefined);
      batches.push(entries);
      return statements.map((_, idx) => ({
        success: true,
        results: [],
        meta: { changes: options.batchChanges?.[idx] ?? 1 },
      }));
    },
  } as unknown as D1Database;

  return { db, prepared, batches, runs };
}

describe("bounded maintenance queries", () => {
  it("bounds transient record deletes with clamped LIMIT subqueries while preserving atomic reservation reclamation", async () => {
    const mock = createMaintenanceMockDb({});
    await expireTransientRecords(mock.db, 1_700_000_000_000, 5_000);

    expect(mock.batches).toHaveLength(1);
    const statements = mock.batches[0] ?? [];
    expect(statements).toHaveLength(5);

    for (const stmt of statements) {
      expect(stmt.sql).toContain("LIMIT ?2");
      expect(stmt.params).toEqual([1_700_000_000_000, 1_000]);
    }
    expect(statements[0]?.sql).toContain("DELETE FROM oauth_states");
    expect(statements[1]?.sql).toContain("DELETE FROM sessions");
    expect(statements[2]?.sql).toContain("DELETE FROM byok_credentials");
    expect(statements[3]?.sql).toContain("DELETE FROM idempotency_keys");
    expect(statements[3]?.sql).toContain("WHERE rowid IN");
    expect(statements[4]?.sql).toContain("DELETE FROM doc_intel_jobs");
    expect(statements[4]?.sql).toContain("WHERE rowid IN");
  });

  it("bounds all 4 aged flush deletes and caps threads separately for cascade safety", async () => {
    const mock = createMaintenanceMockDb({
      lastSyncedSeq: 42,
      batchChanges: [10, 20, 5, 2],
    });
    const nowMs = 1_700_000_000_000;
    const flushed = await flushAgedSyncedRows(mock.db, 30, nowMs, "http", 500, 500);

    expect(flushed).toBe(37);
    expect(mock.batches).toHaveLength(1);
    const statements = mock.batches[0] ?? [];
    expect(statements).toHaveLength(4);

    for (const stmt of statements) {
      expect(stmt.sql).toContain("LIMIT ?3");
    }
    expect(statements[0]?.params[2]).toBe(500);
    expect(statements[1]?.params[2]).toBe(500);
    expect(statements[2]?.params[2]).toBe(500);
    expect(statements[3]?.sql).toContain("DELETE FROM threads");
    expect(statements[3]?.params[2]).toBe(50);
  });

  it("collapses expireExportedRepos into one parameterized IN (...) UPDATE", async () => {
    const mock = createMaintenanceMockDb({
      expiredRepos: ["repo-a", "repo-b", "repo-c"],
    });
    const updated = await expireExportedRepos(mock.db, 20, 1_700_000_000_000);

    expect(updated).toBe(3);
    expect(mock.batches).toHaveLength(0);
    expect(mock.runs).toHaveLength(1);
    expect(mock.runs[0]?.sql).toBe(
      "UPDATE exported_repos SET status = 'expired' WHERE repo_name IN (?1, ?2, ?3)",
    );
    expect(mock.runs[0]?.params).toEqual(["repo-a", "repo-b", "repo-c"]);
  });
});

describe("scheduled cron dispatch isolation", () => {
  async function runScheduled(cron: string, db: D1Database): Promise<void> {
    const tasks: Array<Promise<unknown>> = [];
    const controller = {
      cron,
      scheduledTime: 1_700_000_000_000,
      noRetry() {
        return;
      },
    } as unknown as ScheduledController;
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        tasks.push(promise);
      },
      passThroughOnException() {
        return;
      },
    } as unknown as ExecutionContext;
    await worker.scheduled(controller, { DB: db }, ctx);
    await Promise.all(tasks);
  }

  it("runs only 5-minute transient cleanup on */5 * * * *", async () => {
    const mock = createMaintenanceMockDb({
      settings: {
        "postgres_sync.mode": '"disabled"',
      },
    });
    await runScheduled("*/5 * * * *", mock.db);

    const allSql = mock.prepared.map((q) => q.sql).join("\n");
    expect(allSql).toContain("DELETE FROM oauth_states");
    expect(allSql).toContain("DELETE FROM sessions");
    expect(allSql).not.toContain("FROM wal_sync_state");
    expect(allSql).not.toContain("FROM exported_repos");
    expect(mock.prepared.some((q) => q.params[0] === "postgres_sync.flush_after_days")).toBe(false);
  });

  it("runs only hourly flush and repo expiration on 0 * * * *", async () => {
    const mock = createMaintenanceMockDb({
      lastSyncedSeq: 15,
      expiredRepos: ["repo-1"],
      settings: {
        "postgres_sync.flush_after_days": "30",
      },
    });
    await runScheduled("0 * * * *", mock.db);

    const allSql = mock.prepared.map((q) => q.sql).join("\n");
    expect(allSql).toContain("DELETE FROM request_logs");
    expect(allSql).toContain("UPDATE exported_repos SET status = 'expired' WHERE repo_name IN (?1)");
    expect(allSql).not.toContain("DELETE FROM oauth_states");
    expect(allSql).not.toContain("DELETE FROM sessions");
    expect(mock.prepared.some((q) => q.params[0] === "postgres_sync.mode")).toBe(true);
    expect(mock.prepared.some((q) => q.params[0] === "postgres_sync.http_endpoint")).toBe(false);
  });
});
