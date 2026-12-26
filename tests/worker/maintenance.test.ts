import { describe, expect, it, vi } from "vitest";
import {
  PostgresHttpSink,
  type ArchiveSink,
  type WalOutboxRow,
} from "../../src/worker/archive/archive-sink.js";
import {
  computeBackoffMs,
  expireExportedRepos,
  expireTransientRecords,
  flushAgedSyncedRows,
  syncWalBatch,
} from "../../src/worker/maintenance.js";
import { createSqliteD1, seedUserSession } from "./helpers/sqlite-d1.js";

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
      { endpointUrl: "https://archive.example.com/wal" },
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
});

describe("D1 maintenance jobs", () => {
  it("releases expired credit reservations and restores credit_balances.reserved_inr to zero", async () => {
    const db = createSqliteD1();
    try {
      const now = 1_700_000_000_000;
      const usageDate = "2026-12-26";
      const session = await seedUserSession(db, { nowMs: now });

      await db.batch([
        db
          .prepare(
            `INSERT INTO oauth_states (state_hash, provider, intent, expires_at, created_at)
             VALUES ('st_exp', 'github', 'login', ?1, ?2)`,
          )
          .bind(now - 10, now - 100),
        db
          .prepare(
            `INSERT INTO idempotency_keys (scope, user_id, key, request_hash, state, lease_until, expires_at, created_at)
             VALUES ('thread.create', ?1, 'k_exp', 'h1', 'completed', ?2, ?3, ?4)`,
          )
          .bind(session.userId, now - 50, now - 10, now - 100),
        db
          .prepare(
            `INSERT INTO credit_balances (user_id, usage_date, spent_inr, reserved_inr, updated_at)
             VALUES (?1, ?2, 1.0, 2.5, ?3)`,
          )
          .bind(session.userId, usageDate, now - 100),
        db
          .prepare(
            `INSERT INTO credit_reservations (id, user_id, usage_date, estimated_inr, status, expires_at, created_at)
             VALUES ('res_expired', ?1, ?2, 1.5, 'reserved', ?3, ?4)`,
          )
          .bind(session.userId, usageDate, now - 1, now - 100),
        db
          .prepare(
            `INSERT INTO credit_reservations (id, user_id, usage_date, estimated_inr, status, expires_at, created_at)
             VALUES ('res_active', ?1, ?2, 1.0, 'reserved', ?3, ?4)`,
          )
          .bind(session.userId, usageDate, now + 60_000, now - 10),
      ]);

      await expireTransientRecords(db, now);
      // Running a second time must be a safe idempotent no-op.
      await expireTransientRecords(db, now);

      const oauthCount = await db.prepare(`SELECT COUNT(*) AS cnt FROM oauth_states`).first<{ cnt: number }>();
      const idemCount = await db.prepare(`SELECT COUNT(*) AS cnt FROM idempotency_keys`).first<{ cnt: number }>();
      expect(oauthCount?.cnt).toBe(0);
      expect(idemCount?.cnt).toBe(0);

      const expiredRow = await db
        .prepare(`SELECT status FROM credit_reservations WHERE id = 'res_expired'`)
        .first<{ status: string }>();
      const activeRow = await db
        .prepare(`SELECT status FROM credit_reservations WHERE id = 'res_active'`)
        .first<{ status: string }>();
      expect(expiredRow?.status).toBe("released");
      expect(activeRow?.status).toBe("reserved");

      const bal = await db
        .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = ?1 AND usage_date = ?2`)
        .bind(session.userId, usageDate)
        .first<{ spent_inr: number; reserved_inr: number }>();
      expect(bal?.spent_inr).toBeCloseTo(1.0, 5);
      expect(bal?.reserved_inr).toBeCloseTo(1.0, 5);
    } finally {
      db.close();
    }
  });

  it("syncs WAL batches, handles sink outages, flushes aged synced rows, and expires exported repos", async () => {
    const db = createSqliteD1();
    try {
      const now = 1_700_000_000_000;
      const dayMs = 86_400_000;
      const session = await seedUserSession(db, { nowMs: now });

      await db.batch([
        db
          .prepare(
            `INSERT INTO wal_outbox (table_name, row_pk, op, payload_json, created_at)
             VALUES ('audit_logs', 'aud_1', 'UPSERT', '{}', ?1)`,
          )
          .bind(now - 1000),
        db
          .prepare(
            `INSERT INTO wal_outbox (table_name, row_pk, op, payload_json, created_at)
             VALUES ('audit_logs', 'aud_2', 'UPSERT', '{}', ?1)`,
          )
          .bind(now - 500),
      ]);

      const failingSink: ArchiveSink = {
        pushBatch: async () => ({ ok: false, error: "sink down" }),
      };
      const failRes = await syncWalBatch(db, failingSink, 50, now);
      expect(failRes.syncedCount).toBe(0);
      expect(failRes.error).toContain("sink down");

      const okSink: ArchiveSink = {
        pushBatch: async (rows) => ({ ok: true, syncedUpToSeq: rows[rows.length - 1]?.seq ?? 0 }),
      };
      const okRes = await syncWalBatch(db, okSink, 50, now + 100);
      expect(okRes.syncedCount).toBe(2);

      const syncState = await db
        .prepare(`SELECT last_synced_seq FROM wal_sync_state WHERE id = 1`)
        .first<{ last_synced_seq: number }>();
      expect(syncState?.last_synced_seq).toBe(2);

      // Seed one aged synced log (seq 1) and one unsynced aged log (seq 5).
      await db.batch([
        db
          .prepare(
            `INSERT INTO request_logs (request_id, route, method, status_code, response_code, latency_ms, synced_seq, created_at)
             VALUES ('req_old_synced', '/api/health', 'GET', 200, 'OK', 5, 1, ?1)`,
          )
          .bind(now - 40 * dayMs),
        db
          .prepare(
            `INSERT INTO request_logs (request_id, route, method, status_code, response_code, latency_ms, synced_seq, created_at)
             VALUES ('req_old_unsynced', '/api/health', 'GET', 200, 'OK', 5, 5, ?1)`,
          )
          .bind(now - 40 * dayMs),
        db
          .prepare(
            `INSERT INTO exported_repos (repo_name, user_id, branch, content_sha256, status, created_at, expires_at)
             VALUES ('repo_exp', ?1, 'main', 'sha1', 'active', ?2, ?3)`,
          )
          .bind(session.userId, now - 2 * dayMs, now - 10),
        db
          .prepare(
            `INSERT INTO exported_repos (repo_name, user_id, branch, content_sha256, status, created_at, expires_at)
             VALUES ('repo_live', ?1, 'main', 'sha2', 'active', ?2, ?3)`,
          )
          .bind(session.userId, now, now + dayMs),
      ]);

      const flushed = await flushAgedSyncedRows(db, 30, now);
      expect(flushed).toBe(1);
      const remainingLog = await db
        .prepare(`SELECT request_id FROM request_logs`)
        .all<{ request_id: string }>();
      expect(remainingLog.results?.map((r) => r.request_id)).toEqual(["req_old_unsynced"]);

      const expiredCount = await expireExportedRepos(db, 20, now);
      expect(expiredCount).toBe(1);
      const expRepo = await db
        .prepare(`SELECT status FROM exported_repos WHERE repo_name = 'repo_exp'`)
        .first<{ status: string }>();
      const liveRepo = await db
        .prepare(`SELECT status FROM exported_repos WHERE repo_name = 'repo_live'`)
        .first<{ status: string }>();
      expect(expRepo?.status).toBe("expired");
      expect(liveRepo?.status).toBe("active");
    } finally {
      db.close();
    }
  });
});
