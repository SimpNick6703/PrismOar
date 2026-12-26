import { describe, expect, it, vi } from "vitest";
import {
  PostgresHttpSink,
  type WalOutboxRow,
} from "../../src/worker/archive/archive-sink.js";
import { computeBackoffMs } from "../../src/worker/maintenance.js";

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
