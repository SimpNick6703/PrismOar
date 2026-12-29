/// <reference types="node" />
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { errorEnvelope, okEnvelope } from "../../src/shared/api-envelope.js";
import { parseBoolean, parseRecord, parseString } from "../../src/shared/runtime-guards.js";
import {
  D1IdempotencyStore,
  InMemoryIdempotencyStore,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  withIdempotency,
} from "../../src/worker/idempotency.js";

function parseReplyData(value: unknown): { readonly reply: string } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const reply = parseString(rec["reply"]);
  if (reply === null) return null;
  return { reply };
}

function parseIdData(value: unknown): { readonly id: string } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  if (id === null) return null;
  return { id };
}

function parseOkData(value: unknown): { readonly ok: boolean } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const ok = parseBoolean(rec["ok"]);
  if (ok === null) return null;
  return { ok };
}

function toSqlValue(value: unknown): SQLInputValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") {
    return value;
  }
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Uint8Array) return value;
  return String(value);
}

interface InlineSqliteD1 extends D1Database {
  close(): void;
}

function createSqliteD1(): InlineSqliteD1 {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  const initSql = readFileSync(resolve(process.cwd(), "migrations/0001_init.sql"), "utf8");
  sqlite.exec(initSql);

  const makeStmt = (sql: string, bound: readonly SQLInputValue[] = []): D1PreparedStatement => {
    const stmt: D1PreparedStatement = {
      bind(...values: unknown[]): D1PreparedStatement {
        return makeStmt(sql, values.map(toSqlValue));
      },
      async first<T = unknown>(colName?: string): Promise<T | null> {
        const row = sqlite.prepare(sql).get(...bound) as Record<string, unknown> | undefined;
        if (row === undefined) return null;
        if (colName !== undefined) return (row[colName] ?? null) as T | null;
        return row as unknown as T;
      },
      async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const trimmed = sql.trimStart().toUpperCase();
        const returnsRows =
          trimmed.startsWith("SELECT") ||
          trimmed.startsWith("PRAGMA") ||
          /\bRETURNING\b/i.test(sql);
        if (returnsRows) {
          const rows = sqlite.prepare(sql).all(...bound) as Record<string, unknown>[];
          return {
            results: rows.map((row) => ({ ...row }) as T),
            success: true,
            meta: {
              duration: 0,
              size_after: 0,
              rows_read: rows.length,
              rows_written: 0,
              last_row_id: 0,
              changed_db: false,
              changes: rows.length,
            },
          };
        }
        const res = sqlite.prepare(sql).run(...bound);
        return {
          results: [],
          success: true,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: 0,
            rows_written: Number(res.changes),
            last_row_id: Number(res.lastInsertRowid),
            changed_db: Number(res.changes) > 0,
            changes: Number(res.changes),
          },
        };
      },
      async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const rows = sqlite.prepare(sql).all(...bound) as unknown as T[];
        return {
          results: rows,
          success: true,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: rows.length,
            rows_written: 0,
            last_row_id: 0,
            changed_db: false,
            changes: 0,
          },
        };
      },
      raw: (async (options?: { columnNames?: boolean }): Promise<unknown[]> => {
        const rows = sqlite.prepare(sql).all(...bound) as Record<string, unknown>[];
        if (options?.columnNames) {
          const cols = rows.length > 0 ? Object.keys(rows[0] ?? {}) : [];
          return [cols, ...rows.map((r) => Object.values(r))];
        }
        return rows.map((r) => Object.values(r));
      }) as D1PreparedStatement["raw"],
    };
    return stmt;
  };

  return {
    prepare(query: string): D1PreparedStatement {
      return makeStmt(query);
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      sqlite.exec("BEGIN");
      try {
        const results: D1Result<T>[] = [];
        for (const s of statements) {
          results.push(await s.run<T>());
        }
        sqlite.exec("COMMIT");
        return results;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
    async exec(query: string): Promise<D1ExecResult> {
      sqlite.exec(query);
      return { count: 1, duration: 0 };
    },
    withSession(): D1DatabaseSession {
      throw new Error("withSession not implemented in inline test harness");
    },
    async dump(): Promise<ArrayBuffer> {
      return new ArrayBuffer(0);
    },
    close(): void {
      sqlite.close();
    },
  };
}

async function seedUserSession(
  db: D1Database,
  opts: { readonly nowMs?: number } = {},
): Promise<{ readonly userId: string }> {
  const now = opts.nowMs ?? Date.now();
  const userId = `usr_${crypto.randomUUID()}`;
  await db
    .prepare(
      `INSERT INTO users (id, display_name, avatar_url, created_at, updated_at)
       VALUES (?1, ?2, NULL, ?3, ?3)`,
    )
    .bind(userId, "Idempotency Tester", now)
    .run();
  return { userId };
}

describe("withIdempotency state machine", () => {
  it("replays exact ApiEnvelope on repeated identical key and request hash", async () => {
    const store = new InMemoryIdempotencyStore();
    let calls = 0;

    const first = await withIdempotency(
      store,
      {
        scope: "thread.turn",
        userId: "usr_1",
        key: "11111111-1111-4111-8111-111111111111",
        payloadJson: JSON.stringify({ prompt: "hello" }),
        nowMs: 1_000,
      },
      parseReplyData,
      async () => {
        calls += 1;
        return okEnvelope({
          requestId: "req-12345678",
          data: { reply: "hi" },
          message: "Turn completed.",
        });
      },
    );

    const second = await withIdempotency(
      store,
      {
        scope: "thread.turn",
        userId: "usr_1",
        key: "11111111-1111-4111-8111-111111111111",
        payloadJson: JSON.stringify({ prompt: "hello" }),
        nowMs: 2_000,
      },
      parseReplyData,
      async () => {
        calls += 1;
        return okEnvelope({
          requestId: "req-99999999",
          data: { reply: "should not run" },
          message: "Duplicate.",
        });
      },
    );

    expect(calls).toBe(1);
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.envelope.data).toEqual({ reply: "hi" });
    expect(second.envelope.requestId).toBe("req-12345678");
  });

  it("rejects key reuse with different payload hash (422)", async () => {
    const store = new InMemoryIdempotencyStore();
    await withIdempotency(
      store,
      {
        scope: "thread.create",
        userId: "usr_1",
        key: "22222222-2222-4222-8222-222222222222",
        payloadJson: JSON.stringify({ title: "A" }),
        nowMs: 1_000,
      },
      parseIdData,
      async () =>
        okEnvelope({ requestId: "req-11111111", data: { id: "t1" }, message: "Created." }),
    );

    const conflict = await withIdempotency(
      store,
      {
        scope: "thread.create",
        userId: "usr_1",
        key: "22222222-2222-4222-8222-222222222222",
        payloadJson: JSON.stringify({ title: "B" }),
        nowMs: 2_000,
      },
      parseIdData,
      async () =>
        okEnvelope({ requestId: "req-22222222", data: { id: "t2" }, message: "Created." }),
    );

    expect(conflict.envelope.success).toBe(false);
    expect(conflict.envelope.statusCode).toBe(422);
    expect(conflict.envelope.responseCode).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("returns 409 REQUEST_IN_PROGRESS when active lease exists", async () => {
    const store = new InMemoryIdempotencyStore();
    await store.tryClaim({
      scope: "thread.turn",
      userId: "usr_1",
      key: "33333333-3333-4333-8333-333333333333",
      requestHash: "samehash",
      nowMs: 1_000,
      leaseMs: 60_000,
    });

    const inFlight = await withIdempotency(
      store,
      {
        scope: "thread.turn",
        userId: "usr_1",
        key: "33333333-3333-4333-8333-333333333333",
        payloadJson: "ignored",
        nowMs: 5_000,
        requestHashOverride: "samehash",
      },
      parseOkData,
      async () =>
        okEnvelope({ requestId: "req-33333333", data: { ok: true }, message: "OK" }),
    );

    expect(inFlight.envelope.statusCode).toBe(409);
    expect(inFlight.envelope.responseCode).toBe("REQUEST_IN_PROGRESS");
  });

  it("returns 500 IDEMPOTENCY_CACHE_CORRUPTED when replayed envelope fails runtime validation", async () => {
    const store = new InMemoryIdempotencyStore();
    const claimed = await store.tryClaim({
      scope: "thread.turn",
      userId: "usr_1",
      key: "44444444-4444-4444-8444-444444444444",
      requestHash: "corrupthash",
      nowMs: 1_000,
      leaseMs: 60_000,
    });
    expect(claimed.kind).toBe("claimed");
    if (claimed.kind !== "claimed") {
      throw new Error("expected claimed");
    }
    await store.complete(
      "thread.turn",
      "usr_1",
      "44444444-4444-4444-8444-444444444444",
      okEnvelope({
        requestId: "req-44444444",
        data: { reply: 12345 },
        message: "Corrupted payload shape",
      }),
      1_500,
      claimed.leaseUntil,
    );

    const replay = await withIdempotency(
      store,
      {
        scope: "thread.turn",
        userId: "usr_1",
        key: "44444444-4444-4444-8444-444444444444",
        payloadJson: "ignored",
        nowMs: 2_000,
        requestHashOverride: "corrupthash",
      },
      parseReplyData,
      async () =>
        okEnvelope({ requestId: "req-55555555", data: { reply: "fresh" }, message: "OK" }),
    );

    expect(replay.replayed).toBe(false);
    expect(replay.envelope.success).toBe(false);
    expect(replay.envelope.statusCode).toBe(500);
    expect(replay.envelope.responseCode).toBe("IDEMPOTENCY_CACHE_CORRUPTED");
  });

  it("recovers from failed_retryable, reclaims expired leases, and expires keys after 24h TTL", async () => {
    const store = new InMemoryIdempotencyStore();
    const key = "44444444-4444-4444-8444-444444444444";

    await expect(
      withIdempotency(
        store,
        {
          scope: "thread.turn",
          userId: "usr_1",
          key,
          payloadJson: JSON.stringify({ prompt: "retry-me" }),
          nowMs: 1_000,
        },
        parseOkData,
        async () => {
          throw new Error("transient upstream outage");
        },
      ),
    ).rejects.toThrow("transient upstream outage");

    const recovered = await withIdempotency(
      store,
      {
        scope: "thread.turn",
        userId: "usr_1",
        key,
        payloadJson: JSON.stringify({ prompt: "retry-me" }),
        nowMs: 2_000,
      },
      parseOkData,
      async () =>
        okEnvelope({ requestId: "req-recovered", data: { ok: true }, message: "Recovered." }),
    );
    expect(recovered.replayed).toBe(false);
    expect(recovered.envelope.requestId).toBe("req-recovered");

    // Lease-expiry reclaim: claim a lease at t=1_000 for 60_000ms, then reclaim at t=62_000.
    const leaseKey = "55555555-5555-4555-8555-555555555555";
    await store.tryClaim({
      scope: "thread.turn",
      userId: "usr_1",
      key: leaseKey,
      requestHash: "lease-hash",
      nowMs: 1_000,
      leaseMs: 60_000,
    });
    const reclaimed = await withIdempotency(
      store,
      {
        scope: "thread.turn",
        userId: "usr_1",
        key: leaseKey,
        payloadJson: "ignored",
        requestHashOverride: "lease-hash",
        nowMs: 62_000,
      },
      parseOkData,
      async () =>
        okEnvelope({ requestId: "req-reclaimed", data: { ok: true }, message: "Reclaimed." }),
    );
    expect(reclaimed.replayed).toBe(false);
    expect(reclaimed.envelope.requestId).toBe("req-reclaimed");

    // 24h TTL expiry allows reusing key with a fresh payload.
    const afterTtl = await withIdempotency(
      store,
      {
        scope: "thread.turn",
        userId: "usr_1",
        key,
        payloadJson: JSON.stringify({ prompt: "brand-new-after-24h" }),
        nowMs: 2_000 + 86_400_000 + 1,
      },
      parseOkData,
      async () =>
        okEnvelope({ requestId: "req-fresh", data: { ok: true }, message: "Fresh." }),
    );
    expect(afterTtl.replayed).toBe(false);
    expect(afterTtl.envelope.requestId).toBe("req-fresh");
  });

  it("marks returned 5xx and retryable error envelopes as failed_retryable while caching non-retryable 4xx", async () => {
    const store = new InMemoryIdempotencyStore();
    const cases: ReadonlyArray<{
      readonly key: string;
      readonly statusCode: number;
      readonly responseCode: string;
      readonly retryable: boolean;
    }> = [
      { key: "50000000-0000-4000-8000-000000000500", statusCode: 500, responseCode: "CREDIT_RESERVATION_FAILED", retryable: true },
      { key: "50000000-0000-4000-8000-000000000502", statusCode: 502, responseCode: "TURN_UPSTREAM_FAILED", retryable: true },
      { key: "50000000-0000-4000-8000-000000000503", statusCode: 503, responseCode: "MODERATION_UNAVAILABLE", retryable: true },
      { key: "50000000-0000-4000-8000-000000000429", statusCode: 429, responseCode: "TRANSIENT_RATE_LIMIT", retryable: true },
    ];

    for (const tc of cases) {
      let calls = 0;
      const first = await withIdempotency(
        store,
        {
          scope: "thread.turn",
          userId: "usr_1",
          key: tc.key,
          payloadJson: JSON.stringify({ message: "retryable" }),
          nowMs: 1_000,
        },
        parseOkData,
        async () => {
          calls += 1;
          return errorEnvelope({
            requestId: `req-${tc.statusCode}`,
            statusCode: tc.statusCode,
            responseCode: tc.responseCode,
            message: "Transient failure.",
            retryable: tc.retryable,
          });
        },
      );
      expect(first.replayed).toBe(false);
      expect(first.envelope.statusCode).toBe(tc.statusCode);
      expect(first.envelope.responseCode).toBe(tc.responseCode);

      // Different payload with the same key still fails with 422 IDEMPOTENCY_KEY_REUSED.
      const mismatch = await withIdempotency(
        store,
        {
          scope: "thread.turn",
          userId: "usr_1",
          key: tc.key,
          payloadJson: JSON.stringify({ message: "different" }),
          nowMs: 1_500,
        },
        parseOkData,
        async () => okEnvelope({ requestId: "req-unused", data: { ok: true }, message: "OK" }),
      );
      expect(mismatch.envelope.statusCode).toBe(422);
      expect(mismatch.envelope.responseCode).toBe("IDEMPOTENCY_KEY_REUSED");

      // Same payload reclaims the key and executes the handler again.
      const retry = await withIdempotency(
        store,
        {
          scope: "thread.turn",
          userId: "usr_1",
          key: tc.key,
          payloadJson: JSON.stringify({ message: "retryable" }),
          nowMs: 2_000,
        },
        parseOkData,
        async () => {
          calls += 1;
          return okEnvelope({ requestId: `req-ok-${tc.statusCode}`, data: { ok: true }, message: "OK" });
        },
      );
      expect(retry.replayed).toBe(false);
      expect(retry.envelope.statusCode).toBe(200);
      expect(calls).toBe(2);
    }

    // Non-retryable 400 error remains cached as completed and replays verbatim.
    let deterministicCalls = 0;
    const key400 = "40000000-0000-4000-8000-000000000400";
    const first400 = await withIdempotency(
      store,
      {
        scope: "thread.turn",
        userId: "usr_1",
        key: key400,
        payloadJson: JSON.stringify({ message: "" }),
        nowMs: 1_000,
      },
      parseOkData,
      async () => {
        deterministicCalls += 1;
        return errorEnvelope({
          requestId: "req-400",
          statusCode: 400,
          responseCode: "INVALID_MESSAGE",
          message: "Empty message.",
          retryable: false,
        });
      },
    );
    expect(first400.replayed).toBe(false);
    expect(first400.envelope.statusCode).toBe(400);

    const replay400 = await withIdempotency(
      store,
      {
        scope: "thread.turn",
        userId: "usr_1",
        key: key400,
        payloadJson: JSON.stringify({ message: "" }),
        nowMs: 2_000,
      },
      parseOkData,
      async () => {
        deterministicCalls += 1;
        return okEnvelope({ requestId: "req-should-not-run", data: { ok: true }, message: "OK" });
      },
    );
    expect(replay400.replayed).toBe(true);
    expect(replay400.envelope.statusCode).toBe(400);
    expect(deterministicCalls).toBe(1);
  });

  it("fences stale lease holders in InMemoryIdempotencyStore, detects corrupt null envelopes, and propagates requestId across error envelopes", async () => {
    expect(MAX_IDEMPOTENCY_KEY_LENGTH).toBe(128);

    const store = new InMemoryIdempotencyStore();
    const key = "12121212-1212-4121-8121-121212121212";
    const claim1 = await store.tryClaim({
      scope: "thread.create",
      userId: "usr_1",
      key,
      requestHash: "hash-fence",
      nowMs: 1_000,
      leaseMs: 60_000,
    });
    expect(claim1).toEqual({ kind: "claimed", leaseUntil: 61_000 });
    if (claim1.kind !== "claimed") throw new Error("expected claim1");

    // Worker 2 reclaims after lease expiry and completes.
    const claim2 = await store.tryClaim({
      scope: "thread.create",
      userId: "usr_1",
      key,
      requestHash: "hash-fence",
      nowMs: 70_000,
      leaseMs: 60_000,
    });
    expect(claim2).toEqual({ kind: "claimed", leaseUntil: 130_000 });
    if (claim2.kind !== "claimed") throw new Error("expected claim2");

    const winnerEnvelope = okEnvelope({
      requestId: "req-winner",
      data: { id: "thr_winner" },
      message: "Winner.",
    });
    await store.complete("thread.create", "usr_1", key, winnerEnvelope, 71_000, claim2.leaseUntil);

    // Late failRetryable and late complete from Worker 1 must leave completed row intact.
    await store.failRetryable("thread.create", "usr_1", key, claim1.leaseUntil);
    await store.complete(
      "thread.create",
      "usr_1",
      key,
      okEnvelope({ requestId: "req-stale", data: { id: "thr_stale" }, message: "Stale." }),
      72_000,
      claim1.leaseUntil,
    );

    const replay = await store.tryClaim({
      scope: "thread.create",
      userId: "usr_1",
      key,
      requestHash: "hash-fence",
      nowMs: 73_000,
      leaseMs: 60_000,
    });
    expect(replay).toEqual({ kind: "replay", envelope: winnerEnvelope });

    // Corrupt completed record with null envelope in InMemoryIdempotencyStore returns { kind: "corrupt" }.
    const corruptKey = "13131313-1313-4131-8131-131313131313";
    const corruptStore = new InMemoryIdempotencyStore([
      [
        `thread.create:usr_1:${corruptKey}`,
        {
          requestHash: "hash-corrupt",
          state: "completed",
          envelope: null,
          leaseUntil: 1_000,
          expiresAt: 100_000,
        },
      ],
    ]);
    const corruptClaim = await corruptStore.tryClaim({
      scope: "thread.create",
      userId: "usr_1",
      key: corruptKey,
      requestHash: "hash-corrupt",
      nowMs: 2_000,
      leaseMs: 60_000,
    });
    expect(corruptClaim).toEqual({ kind: "corrupt" });

    // Propagate caller requestId across 409, 422, 500 (corrupt), and 500 (cache corrupted) envelopes.
    const corruptRes = await withIdempotency(
      corruptStore,
      {
        scope: "thread.create",
        userId: "usr_1",
        key: corruptKey,
        payloadJson: "ignored",
        requestHashOverride: "hash-corrupt",
        nowMs: 2_000,
        requestId: "req-caller-corrupt",
      },
      parseIdData,
      async () => okEnvelope({ requestId: "unused", data: { id: "x" }, message: "unused" }),
    );
    expect(corruptRes.envelope.statusCode).toBe(500);
    expect(corruptRes.envelope.responseCode).toBe("IDEMPOTENCY_STORAGE_CORRUPT");
    expect(corruptRes.envelope.requestId).toBe("req-caller-corrupt");

    const mismatchRes = await withIdempotency(
      store,
      {
        scope: "thread.create",
        userId: "usr_1",
        key,
        payloadJson: "different",
        requestHashOverride: "hash-different",
        nowMs: 74_000,
        requestId: "req-caller-422",
      },
      parseIdData,
      async () => okEnvelope({ requestId: "unused", data: { id: "x" }, message: "unused" }),
    );
    expect(mismatchRes.envelope.statusCode).toBe(422);
    expect(mismatchRes.envelope.requestId).toBe("req-caller-422");

    const inProgKey = "14141414-1414-4141-8141-141414141414";
    await store.tryClaim({
      scope: "thread.create",
      userId: "usr_1",
      key: inProgKey,
      requestHash: "hash-inprog",
      nowMs: 1_000,
      leaseMs: 60_000,
    });
    const inProgRes = await withIdempotency(
      store,
      {
        scope: "thread.create",
        userId: "usr_1",
        key: inProgKey,
        payloadJson: "ignored",
        requestHashOverride: "hash-inprog",
        nowMs: 2_000,
        requestId: "req-caller-409",
      },
      parseIdData,
      async () => okEnvelope({ requestId: "unused", data: { id: "x" }, message: "unused" }),
    );
    expect(inProgRes.envelope.statusCode).toBe(409);
    expect(inProgRes.envelope.requestId).toBe("req-caller-409");

    const badShapeKey = "15151515-1515-4151-8151-151515151515";
    const badShapeClaim = await store.tryClaim({
      scope: "thread.create",
      userId: "usr_1",
      key: badShapeKey,
      requestHash: "hash-badshape",
      nowMs: 1_000,
      leaseMs: 60_000,
    });
    if (badShapeClaim.kind !== "claimed") throw new Error("expected badShapeClaim");
    await store.complete(
      "thread.create",
      "usr_1",
      badShapeKey,
      okEnvelope({ requestId: "req-orig", data: { id: 999 }, message: "Bad shape" }),
      1_500,
      badShapeClaim.leaseUntil,
    );
    const badShapeRes = await withIdempotency(
      store,
      {
        scope: "thread.create",
        userId: "usr_1",
        key: badShapeKey,
        payloadJson: "ignored",
        requestHashOverride: "hash-badshape",
        nowMs: 2_000,
        requestId: "req-caller-cache-corrupt",
      },
      parseIdData,
      async () => okEnvelope({ requestId: "unused", data: { id: "x" }, message: "unused" }),
    );
    expect(badShapeRes.envelope.statusCode).toBe(500);
    expect(badShapeRes.envelope.responseCode).toBe("IDEMPOTENCY_CACHE_CORRUPTED");
    expect(badShapeRes.envelope.requestId).toBe("req-caller-cache-corrupt");
  });
});

describe("D1IdempotencyStore", () => {
  it("persists claims, replays completed responses, enforces 422/409, reclaims retryable/expired rows, and fails closed on corrupt JSON", async () => {
    const db = createSqliteD1();
    try {
      const session = await seedUserSession(db, { nowMs: 1_000 });
      const store = new D1IdempotencyStore(db);
      const key = "66666666-6666-4666-8666-666666666666";

      let executions = 0;
      const first = await withIdempotency(
        store,
        {
          scope: "thread.create",
          userId: session.userId,
          key,
          payloadJson: JSON.stringify({ mode: "diagnose" }),
          nowMs: 1_000,
        },
        parseIdData,
        async () => {
          executions += 1;
          return okEnvelope({
            requestId: "req-d1-first",
            statusCode: 201,
            data: { id: "thr_1" },
            message: "Created.",
          });
        },
      );
      expect(first.replayed).toBe(false);
      expect(executions).toBe(1);

      const replay = await withIdempotency(
        store,
        {
          scope: "thread.create",
          userId: session.userId,
          key,
          payloadJson: JSON.stringify({ mode: "diagnose" }),
          nowMs: 2_000,
        },
        parseIdData,
        async () => {
          executions += 1;
          return okEnvelope({ requestId: "req-d1-dup", data: { id: "thr_2" }, message: "Dup" });
        },
      );
      expect(replay.replayed).toBe(true);
      expect(replay.envelope.requestId).toBe("req-d1-first");
      expect(replay.envelope.statusCode).toBe(201);
      expect(executions).toBe(1);

      const mismatch = await withIdempotency(
        store,
        {
          scope: "thread.create",
          userId: session.userId,
          key,
          payloadJson: JSON.stringify({ mode: "quest" }),
          nowMs: 3_000,
        },
        parseIdData,
        async () => okEnvelope({ requestId: "req-nope", data: { id: "thr_nope" }, message: "Nope" }),
      );
      expect(mismatch.envelope.statusCode).toBe(422);
      expect(mismatch.envelope.responseCode).toBe("IDEMPOTENCY_KEY_REUSED");

      // In-progress active lease returns 409, then expired lease reclaims cleanly.
      const leaseKey = "77777777-7777-4777-8777-777777777777";
      await store.tryClaim({
        scope: "thread.turn",
        userId: session.userId,
        key: leaseKey,
        requestHash: "d1-hash",
        nowMs: 10_000,
        leaseMs: 60_000,
      });
      const inFlight = await withIdempotency(
        store,
        {
          scope: "thread.turn",
          userId: session.userId,
          key: leaseKey,
          payloadJson: "ignored",
          requestHashOverride: "d1-hash",
          nowMs: 20_000,
        },
        parseOkData,
        async () => okEnvelope({ requestId: "req-nope", data: { ok: false }, message: "Nope" }),
      );
      expect(inFlight.envelope.statusCode).toBe(409);
      expect(inFlight.envelope.responseCode).toBe("REQUEST_IN_PROGRESS");

      const reclaimed = await withIdempotency(
        store,
        {
          scope: "thread.turn",
          userId: session.userId,
          key: leaseKey,
          payloadJson: "ignored",
          requestHashOverride: "d1-hash",
          nowMs: 71_000,
        },
        parseOkData,
        async () => okEnvelope({ requestId: "req-d1-reclaimed", data: { ok: true }, message: "OK" }),
      );
      expect(reclaimed.replayed).toBe(false);
      expect(reclaimed.envelope.requestId).toBe("req-d1-reclaimed");

      // failed_retryable recovery in D1.
      const retryKey = "88888888-8888-4888-8888-888888888888";
      await expect(
        withIdempotency(
          store,
          {
            scope: "thread.turn",
            userId: session.userId,
            key: retryKey,
            payloadJson: JSON.stringify({ message: "hi" }),
            nowMs: 10_000,
          },
          parseOkData,
          async () => {
            throw new Error("boom");
          },
        ),
      ).rejects.toThrow("boom");

      const retryOk = await withIdempotency(
        store,
        {
          scope: "thread.turn",
          userId: session.userId,
          key: retryKey,
          payloadJson: JSON.stringify({ message: "hi" }),
          nowMs: 11_000,
        },
        parseOkData,
        async () => okEnvelope({ requestId: "req-d1-retry-ok", data: { ok: true }, message: "OK" }),
      );
      expect(retryOk.replayed).toBe(false);
      expect(retryOk.envelope.requestId).toBe("req-d1-retry-ok");

      // 24h TTL expiry allows fresh payload on same key.
      const afterTtl = await withIdempotency(
        store,
        {
          scope: "thread.create",
          userId: session.userId,
          key,
          payloadJson: JSON.stringify({ mode: "quest" }),
          nowMs: 1_000 + 86_400_000 + 100,
        },
        parseIdData,
        async () => okEnvelope({ requestId: "req-d1-ttl", data: { id: "thr_3" }, message: "New" }),
      );
      expect(afterTtl.replayed).toBe(false);
      expect(afterTtl.envelope.requestId).toBe("req-d1-ttl");

      // Corrupt response_json fails closed with 500 IDEMPOTENCY_STORAGE_CORRUPT.
      await db
        .prepare(
          `UPDATE idempotency_keys
           SET response_json = '{not valid json'
           WHERE scope = 'thread.create' AND user_id = ?1 AND key = ?2`,
        )
        .bind(session.userId, key)
        .run();

      const corrupt = await withIdempotency(
        store,
        {
          scope: "thread.create",
          userId: session.userId,
          key,
          payloadJson: JSON.stringify({ mode: "quest" }),
          nowMs: 1_000 + 86_400_000 + 200,
        },
        parseIdData,
        async () => okEnvelope({ requestId: "req-unused", data: { id: "unused" }, message: "Unused" }),
      );
      expect(corrupt.replayed).toBe(false);
      expect(corrupt.envelope.statusCode).toBe(500);
      expect(corrupt.envelope.responseCode).toBe("IDEMPOTENCY_STORAGE_CORRUPT");
    } finally {
      db.close();
    }
  });

  it("marks returned 5xx and retryable error envelopes as failed_retryable in D1 and replays non-retryable 4xx", async () => {
    const db = createSqliteD1();
    try {
      const session = await seedUserSession(db, { nowMs: 1_000 });
      const store = new D1IdempotencyStore(db);
      const retryKey = "99999999-9999-4999-8999-999999999502";

      const failed = await withIdempotency(
        store,
        {
          scope: "thread.turn",
          userId: session.userId,
          key: retryKey,
          payloadJson: JSON.stringify({ message: "hello" }),
          nowMs: 1_000,
        },
        parseOkData,
        async () =>
          errorEnvelope({
            requestId: "req-d1-502",
            statusCode: 502,
            responseCode: "TURN_UPSTREAM_FAILED",
            message: "Upstream error.",
            retryable: true,
          }),
      );
      expect(failed.replayed).toBe(false);
      expect(failed.envelope.statusCode).toBe(502);

      const rowAfterFail = await db
        .prepare(`SELECT state FROM idempotency_keys WHERE scope = 'thread.turn' AND user_id = ?1 AND key = ?2`)
        .bind(session.userId, retryKey)
        .first<{ state: string }>();
      expect(rowAfterFail?.state).toBe("failed_retryable");

      // Different payload still returns 422 IDEMPOTENCY_KEY_REUSED.
      const mismatch = await withIdempotency(
        store,
        {
          scope: "thread.turn",
          userId: session.userId,
          key: retryKey,
          payloadJson: JSON.stringify({ message: "changed" }),
          nowMs: 1_500,
        },
        parseOkData,
        async () => okEnvelope({ requestId: "req-unused", data: { ok: true }, message: "OK" }),
      );
      expect(mismatch.envelope.statusCode).toBe(422);

      // Identical payload reclaims and completes with 200.
      const recovered = await withIdempotency(
        store,
        {
          scope: "thread.turn",
          userId: session.userId,
          key: retryKey,
          payloadJson: JSON.stringify({ message: "hello" }),
          nowMs: 2_000,
        },
        parseOkData,
        async () => okEnvelope({ requestId: "req-d1-200", data: { ok: true }, message: "OK" }),
      );
      expect(recovered.replayed).toBe(false);
      expect(recovered.envelope.statusCode).toBe(200);

      // Subsequent identical retry replays the completed 200.
      const replayed = await withIdempotency(
        store,
        {
          scope: "thread.turn",
          userId: session.userId,
          key: retryKey,
          payloadJson: JSON.stringify({ message: "hello" }),
          nowMs: 3_000,
        },
        parseOkData,
        async () => okEnvelope({ requestId: "req-unused-2", data: { ok: false }, message: "Nope" }),
      );
      expect(replayed.replayed).toBe(true);
      expect(replayed.envelope.requestId).toBe("req-d1-200");

      // Non-retryable 403 error is stored as completed and replayed.
      const key403 = "99999999-9999-4999-8999-999999999403";
      let calls403 = 0;
      const first403 = await withIdempotency(
        store,
        {
          scope: "thread.turn",
          userId: session.userId,
          key: key403,
          payloadJson: JSON.stringify({ model: "blocked" }),
          nowMs: 4_000,
        },
        parseOkData,
        async () => {
          calls403 += 1;
          return errorEnvelope({
            requestId: "req-d1-403",
            statusCode: 403,
            responseCode: "MODEL_NOT_ALLOWED",
            message: "Not allowed.",
            retryable: false,
          });
        },
      );
      expect(first403.envelope.statusCode).toBe(403);

      const replay403 = await withIdempotency(
        store,
        {
          scope: "thread.turn",
          userId: session.userId,
          key: key403,
          payloadJson: JSON.stringify({ model: "blocked" }),
          nowMs: 5_000,
        },
        parseOkData,
        async () => {
          calls403 += 1;
          return okEnvelope({ requestId: "req-unused-3", data: { ok: true }, message: "OK" });
        },
      );
      expect(replay403.replayed).toBe(true);
      expect(replay403.envelope.statusCode).toBe(403);
      expect(calls403).toBe(1);
    } finally {
      db.close();
    }
  });

  it("executes exactly 1 D1 round-trip across all tryClaim outcomes", async () => {
    const baseDb = createSqliteD1();
    let rpcCount = 0;
    const rawByWrapped = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
    const wrapStmt = (stmt: D1PreparedStatement): D1PreparedStatement => {
      const wrapped: D1PreparedStatement = {
        bind(...values: unknown[]): D1PreparedStatement {
          return wrapStmt(stmt.bind(...values));
        },
        async first<T = unknown>(colName?: string): Promise<T | null> {
          rpcCount += 1;
          return colName !== undefined ? stmt.first<T>(colName) : stmt.first<T>();
        },
        async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
          rpcCount += 1;
          return stmt.run<T>();
        },
        async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
          rpcCount += 1;
          return stmt.all<T>();
        },
        raw: (async (options?: { columnNames?: boolean }): Promise<unknown[]> => {
          rpcCount += 1;
          return options?.columnNames
            ? stmt.raw({ columnNames: true })
            : stmt.raw({ columnNames: false });
        }) as D1PreparedStatement["raw"],
      };
      rawByWrapped.set(wrapped, stmt);
      return wrapped;
    };

    const countingDb: D1Database = {
      prepare(query: string): D1PreparedStatement {
        return wrapStmt(baseDb.prepare(query));
      },
      async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
        rpcCount += 1;
        return baseDb.batch<T>(statements.map((s) => rawByWrapped.get(s) ?? s));
      },
      async exec(query: string): Promise<D1ExecResult> {
        rpcCount += 1;
        return baseDb.exec(query);
      },
      withSession(): D1DatabaseSession {
        return baseDb.withSession();
      },
      async dump(): Promise<ArrayBuffer> {
        return baseDb.dump();
      },
    };

    try {
      const session = await seedUserSession(baseDb, { nowMs: 1_000 });
      const store = new D1IdempotencyStore(countingDb);
      const key = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

      // 1. Fresh claim: 1 D1 round-trip
      rpcCount = 0;
      const fresh = await store.tryClaim({
        scope: "thread.turn",
        userId: session.userId,
        key,
        requestHash: "hash-a",
        nowMs: 1_000,
        leaseMs: 60_000,
      });
      expect(fresh).toEqual({ kind: "claimed", leaseUntil: 61_000 });
      expect(rpcCount).toBe(1);

      // 2. Active in_progress conflict: 1 D1 round-trip
      rpcCount = 0;
      const inProgress = await store.tryClaim({
        scope: "thread.turn",
        userId: session.userId,
        key,
        requestHash: "hash-a",
        nowMs: 5_000,
        leaseMs: 60_000,
      });
      expect(inProgress).toEqual({ kind: "in_progress" });
      expect(rpcCount).toBe(1);

      // 3. Hash mismatch conflict: 1 D1 round-trip
      rpcCount = 0;
      const mismatch = await store.tryClaim({
        scope: "thread.turn",
        userId: session.userId,
        key,
        requestHash: "hash-other",
        nowMs: 5_000,
        leaseMs: 60_000,
      });
      expect(mismatch).toEqual({ kind: "hash_mismatch" });
      expect(rpcCount).toBe(1);

      // 4. Stale lease reclaim: 1 D1 round-trip
      rpcCount = 0;
      const reclaimedLease = await store.tryClaim({
        scope: "thread.turn",
        userId: session.userId,
        key,
        requestHash: "hash-a",
        nowMs: 62_000,
        leaseMs: 60_000,
      });
      expect(reclaimedLease).toEqual({ kind: "claimed", leaseUntil: 122_000 });
      expect(rpcCount).toBe(1);
      if (reclaimedLease.kind !== "claimed") throw new Error("expected reclaimedLease");

      // 5. failed_retryable reclaim: 1 D1 round-trip
      await store.failRetryable("thread.turn", session.userId, key, reclaimedLease.leaseUntil);
      rpcCount = 0;
      const reclaimedRetryable = await store.tryClaim({
        scope: "thread.turn",
        userId: session.userId,
        key,
        requestHash: "hash-a",
        nowMs: 63_000,
        leaseMs: 60_000,
      });
      expect(reclaimedRetryable).toEqual({ kind: "claimed", leaseUntil: 123_000 });
      expect(rpcCount).toBe(1);
      if (reclaimedRetryable.kind !== "claimed") throw new Error("expected reclaimedRetryable");

      // 6. Completed replay: 1 D1 round-trip
      const completedEnvelope = okEnvelope({
        requestId: "req-rpc-1",
        data: { ok: true },
        message: "OK",
      });
      await store.complete(
        "thread.turn",
        session.userId,
        key,
        completedEnvelope,
        64_000,
        reclaimedRetryable.leaseUntil,
      );
      rpcCount = 0;
      const replay = await store.tryClaim({
        scope: "thread.turn",
        userId: session.userId,
        key,
        requestHash: "hash-a",
        nowMs: 65_000,
        leaseMs: 60_000,
      });
      expect(replay).toEqual({ kind: "replay", envelope: completedEnvelope });
      expect(rpcCount).toBe(1);

      // 7. Corrupt payload: 1 D1 round-trip
      await baseDb
        .prepare(
          `UPDATE idempotency_keys
           SET response_json = '{corrupt'
           WHERE scope = 'thread.turn' AND user_id = ?1 AND key = ?2`,
        )
        .bind(session.userId, key)
        .run();
      rpcCount = 0;
      const corrupt = await store.tryClaim({
        scope: "thread.turn",
        userId: session.userId,
        key,
        requestHash: "hash-a",
        nowMs: 66_000,
        leaseMs: 60_000,
      });
      expect(corrupt).toEqual({ kind: "corrupt" });
      expect(rpcCount).toBe(1);

      // 8. Expired 24h TTL reclaim with different hash: 1 D1 round-trip
      rpcCount = 0;
      const reclaimedExpired = await store.tryClaim({
        scope: "thread.turn",
        userId: session.userId,
        key,
        requestHash: "hash-brand-new",
        nowMs: 64_000 + 86_400_000 + 1,
        leaseMs: 60_000,
      });
      expect(reclaimedExpired).toEqual({
        kind: "claimed",
        leaseUntil: 64_000 + 86_400_000 + 1 + 60_000,
      });
      expect(rpcCount).toBe(1);

      // Edge case: leaseMs <= 0 still claims in 1 D1 round-trip
      rpcCount = 0;
      const zeroLease = await store.tryClaim({
        scope: "thread.turn",
        userId: session.userId,
        key: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        requestHash: "hash-zero-lease",
        nowMs: 100_000,
        leaseMs: 0,
      });
      expect(zeroLease).toEqual({ kind: "claimed", leaseUntil: 100_000 });
      expect(rpcCount).toBe(1);
    } finally {
      baseDb.close();
    }
  });

  it("prevents a stalled lease holder from overwriting a reclaimed completed row in D1IdempotencyStore", async () => {
    const db = createSqliteD1();
    try {
      const session = await seedUserSession(db, { nowMs: 1_000 });
      const store = new D1IdempotencyStore(db);
      const key = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

      const worker1Claim = await store.tryClaim({
        scope: "thread.create",
        userId: session.userId,
        key,
        requestHash: "hash-d1-fence",
        nowMs: 1_000,
        leaseMs: 60_000,
      });
      expect(worker1Claim).toEqual({ kind: "claimed", leaseUntil: 61_000 });
      if (worker1Claim.kind !== "claimed") throw new Error("expected worker1Claim");

      // Worker 2 reclaims expired lease and completes the mutation.
      const worker2Claim = await store.tryClaim({
        scope: "thread.create",
        userId: session.userId,
        key,
        requestHash: "hash-d1-fence",
        nowMs: 70_000,
        leaseMs: 60_000,
      });
      expect(worker2Claim).toEqual({ kind: "claimed", leaseUntil: 130_000 });
      if (worker2Claim.kind !== "claimed") throw new Error("expected worker2Claim");

      const winnerEnvelope = okEnvelope({
        requestId: "req-d1-winner",
        statusCode: 201,
        data: { id: "thr_winner" },
        message: "Created.",
      });
      await store.complete(
        "thread.create",
        session.userId,
        key,
        winnerEnvelope,
        71_000,
        worker2Claim.leaseUntil,
      );

      // Late failRetryable and complete calls from Worker 1 must modify zero rows.
      await store.failRetryable("thread.create", session.userId, key, worker1Claim.leaseUntil);
      await store.complete(
        "thread.create",
        session.userId,
        key,
        okEnvelope({
          requestId: "req-d1-stale",
          statusCode: 201,
          data: { id: "thr_stale" },
          message: "Stale.",
        }),
        72_000,
        worker1Claim.leaseUntil,
      );

      const replay = await store.tryClaim({
        scope: "thread.create",
        userId: session.userId,
        key,
        requestHash: "hash-d1-fence",
        nowMs: 73_000,
        leaseMs: 60_000,
      });
      expect(replay).toEqual({ kind: "replay", envelope: winnerEnvelope });
    } finally {
      db.close();
    }
  });
});
