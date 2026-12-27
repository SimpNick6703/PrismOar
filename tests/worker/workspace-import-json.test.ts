import { describe, expect, it } from "vitest";
import type { ApiEnvelope } from "../../src/shared/api-envelope.js";
import { sha256Hex } from "../../src/worker/crypto.js";
import worker from "../../src/worker/index.js";
import {
  buildChunkedMessageInsertStatements,
  type NormalizedImportMessage,
} from "../../src/worker/routes/workspace.js";

interface CapturedPrepared {
  readonly sql: string;
  readonly params: readonly unknown[];
}

function createImportMockDb(csrfHash: string) {
  const batchedStatements: CapturedPrepared[] = [];
  const idempotencyQueries: string[] = [];

  const db = {
    prepare(sql: string) {
      if (sql.includes("idempotency_keys")) {
        idempotencyQueries.push(sql);
      }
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
              token_hash: "tok_import_1",
              user_id: "usr_import_1",
              csrf_hash: csrfHash,
              preview_role: null,
              expires_at: Date.now() + 60_000,
              display_name: "Importer",
              avatar_url: null,
              is_admin: 0,
            } as unknown as T;
          }
          if (sql.includes("FROM threads WHERE user_id = ?1 AND import_hash = ?2")) {
            return null;
          }
          return null;
        },
        async run() {
          return { success: true, results: [], meta: { changes: 1 } };
        },
      };
      return stmt;
    },
    async batch(stmts: D1PreparedStatement[]) {
      batchedStatements.length = 0;
      for (const s of stmts) {
        const cap = s as unknown as CapturedPrepared;
        batchedStatements.push({ sql: cap.sql, params: cap.params });
      }
      return stmts.map(() => ({ success: true, results: [], meta: {} }));
    },
  } as unknown as D1Database;

  return { db, batchedStatements, idempotencyQueries };
}

describe("POST /api/threads/import-json chunked D1 inserts", () => {
  it("chunks 1, 16, 17, and 200 messages within 96 bind parameters per statement", async () => {
    const csrfToken = "csrf-token-import-1234567890";
    const csrfHash = await sha256Hex(csrfToken);

    const cases: ReadonlyArray<{ count: number; expectedBatchStmts: number }> = [
      { count: 1, expectedBatchStmts: 2 },
      { count: 16, expectedBatchStmts: 2 },
      { count: 17, expectedBatchStmts: 3 },
      { count: 200, expectedBatchStmts: 14 },
    ];

    for (const tc of cases) {
      const { db, batchedStatements } = createImportMockDb(csrfHash);
      const messages = Array.from({ length: tc.count }, (_, idx) => ({
        role: idx % 2 === 0 ? "user" : "assistant",
        contentText: `Imported message ${idx + 1}`,
      }));

      const res = await worker.fetch(
        new Request("https://prismoar.example.com/api/threads/import-json", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://prismoar.example.com",
            Cookie: `__Host-session=session_token_import_0123456789abcdef; __Host-csrf=${csrfToken}`,
            "X-CSRF-Token": csrfToken,
          },
          body: JSON.stringify({ title: `Import ${tc.count}`, mode: "guided_chat", messages }),
        }),
        {
          APP_ORIGIN: "https://prismoar.example.com",
          ENVIRONMENT: "production",
          DB: db,
        },
      );

      expect(res.status, `count=${tc.count}`).toBe(201);
      expect(batchedStatements.length, `count=${tc.count}`).toBe(tc.expectedBatchStmts);
      expect(batchedStatements[0]?.sql).toContain("INSERT INTO threads");

      const msgStmts = batchedStatements.slice(1);
      for (const stmt of msgStmts) {
        expect(stmt.sql).toContain("INSERT INTO messages");
        expect(stmt.params.length).toBeLessThanOrEqual(96);
        expect(stmt.params.length % 6).toBe(0);
      }
      const totalInsertedRows = msgStmts.reduce((sum, s) => sum + s.params.length / 6, 0);
      expect(totalInsertedRows).toBe(tc.count);
    }
  });

  it("skips empty messages and computes token_estimate on the 16000-character sliced text", async () => {
    const csrfToken = "csrf-token-import-slice-987654";
    const csrfHash = await sha256Hex(csrfToken);
    const { db, batchedStatements } = createImportMockDb(csrfHash);

    const oversized = "a".repeat(24_000);
    const res = await worker.fetch(
      new Request("https://prismoar.example.com/api/threads/import-json", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://prismoar.example.com",
          Cookie: `__Host-session=session_token_import_0123456789abcdef; __Host-csrf=${csrfToken}`,
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({
          title: "Oversized",
          mode: "diagnose",
          messages: [
            { role: "user", contentText: "" },
            { role: "assistant", contentText: oversized },
          ],
        }),
      }),
      {
        APP_ORIGIN: "https://prismoar.example.com",
        ENVIRONMENT: "production",
        DB: db,
      },
    );

    expect(res.status).toBe(201);
    expect(batchedStatements).toHaveLength(2);
    const msgParams = batchedStatements[1]?.params ?? [];
    expect(msgParams).toHaveLength(6);
    expect(msgParams[2]).toBe("assistant");
    expect((msgParams[3] as string).length).toBe(16_000);
    // 16,000 / 4 = 4,000 tokens (not 24,000 / 4 = 6,000).
    expect(msgParams[4]).toBe(4_000);
  });

  it("emits zero message statements when all imported messages have empty contentText", () => {
    const { db } = createImportMockDb("unused");
    const emptyList: NormalizedImportMessage[] = [];
    expect(buildChunkedMessageInsertStatements(db, emptyList)).toEqual([]);
  });

  it("rejects all-empty message arrays with HTTP 400 INVALID_IMPORT_MESSAGES and zero batch writes", async () => {
    const csrfToken = "csrf-token-import-empty-msgs";
    const csrfHash = await sha256Hex(csrfToken);
    const { db, batchedStatements } = createImportMockDb(csrfHash);

    const res = await worker.fetch(
      new Request("https://prismoar.example.com/api/threads/import-json", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://prismoar.example.com",
          Cookie: `__Host-session=session_token_import_0123456789abcdef; __Host-csrf=${csrfToken}`,
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({
          title: "Empty Messages",
          mode: "guided_chat",
          messages: [
            { role: "user", contentText: "" },
            { role: "assistant", contentText: 123 },
          ],
        }),
      }),
      {
        APP_ORIGIN: "https://prismoar.example.com",
        ENVIRONMENT: "production",
        DB: db,
      },
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as ApiEnvelope<null>;
    expect(body.responseCode).toBe("INVALID_IMPORT_MESSAGES");
    expect(batchedStatements).toHaveLength(0);
  });
});

describe("POST /api/threads/import-json streaming byte limit", () => {
  it("rejects oversized declared Content-Length with 413 PAYLOAD_TOO_LARGE before reading stream or writing idempotency_keys", async () => {
    const csrfToken = "csrf-token-import-cl-413";
    const csrfHash = await sha256Hex(csrfToken);
    const { db, idempotencyQueries } = createImportMockDb(csrfHash);

    const chunkSize = 64 * 1024;
    const totalChunks = 10; // 655,360 bytes (> 512,000)
    let chunksSent = 0;
    let bytesDelivered = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (chunksSent >= totalChunks) {
            controller.close();
            return;
          }
          chunksSent += 1;
          bytesDelivered += chunkSize;
          controller.enqueue(new Uint8Array(chunkSize).fill(97));
        },
      },
      { highWaterMark: 0 },
    );

    const req = new Request("https://prismoar.example.com/api/threads/import-json", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(chunkSize * totalChunks),
        "Idempotency-Key": "idem-import-oversized-cl-1",
        Origin: "https://prismoar.example.com",
        Cookie: `__Host-session=session_token_import_0123456789abcdef; __Host-csrf=${csrfToken}`,
        "X-CSRF-Token": csrfToken,
      },
      body: stream,
      // @ts-expect-error duplex is required by Node/Undici for streaming request bodies
      duplex: "half",
    });

    const res = await worker.fetch(req, {
      APP_ORIGIN: "https://prismoar.example.com",
      ENVIRONMENT: "production",
      DB: db,
    });

    expect(res.status).toBe(413);
    const body = (await res.json()) as ApiEnvelope<null>;
    expect(body.responseCode).toBe("PAYLOAD_TOO_LARGE");
    expect(req.bodyUsed).toBe(false);
    expect(bytesDelivered).toBe(0);
    expect(idempotencyQueries).toHaveLength(0);
  });

  it("cancels oversized chunked ReadableStream early with 413 PAYLOAD_TOO_LARGE and zero idempotency_keys writes", async () => {
    const csrfToken = "csrf-token-import-chunked-413";
    const csrfHash = await sha256Hex(csrfToken);
    const { db, idempotencyQueries } = createImportMockDb(csrfHash);

    const chunkSize = 64 * 1024;
    const totalChunks = 16; // 1,048,576 bytes (> 512,000)
    const totalPayloadBytes = chunkSize * totalChunks;
    let chunksSent = 0;
    let bytesDelivered = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunksSent >= totalChunks) {
          controller.close();
          return;
        }
        chunksSent += 1;
        bytesDelivered += chunkSize;
        controller.enqueue(new Uint8Array(chunkSize).fill(97));
      },
      cancel() {
        cancelled = true;
      },
    });

    const res = await worker.fetch(
      new Request("https://prismoar.example.com/api/threads/import-json", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "idem-import-oversized-chunked-1",
          Origin: "https://prismoar.example.com",
          Cookie: `__Host-session=session_token_import_0123456789abcdef; __Host-csrf=${csrfToken}`,
          "X-CSRF-Token": csrfToken,
        },
        body: stream,
        // @ts-expect-error duplex is required by Node/Undici for streaming request bodies
        duplex: "half",
      }),
      {
        APP_ORIGIN: "https://prismoar.example.com",
        ENVIRONMENT: "production",
        DB: db,
      },
    );

    expect(res.status).toBe(413);
    const body = (await res.json()) as ApiEnvelope<null>;
    expect(body.responseCode).toBe("PAYLOAD_TOO_LARGE");
    expect(cancelled).toBe(true);
    expect(bytesDelivered).toBeLessThan(totalPayloadBytes);
    expect(idempotencyQueries).toHaveLength(0);
  });

  it("preserves HTTP 201 for valid imports up to 512000 bytes and HTTP 400 INVALID_IMPORT_SIZE for empty bodies", async () => {
    const csrfToken = "csrf-token-import-valid-boundary";
    const csrfHash = await sha256Hex(csrfToken);
    const env = {
      APP_ORIGIN: "https://prismoar.example.com",
      ENVIRONMENT: "production",
      DB: createImportMockDb(csrfHash).db,
    };

    // Exact 512,000-byte valid JSON payload.
    const prefix = '{"title":"Boundary","mode":"guided_chat","messages":[{"role":"user","contentText":"';
    const suffix = '"}]}';
    const paddingLength = 512_000 - prefix.length - suffix.length;
    const exactLimitPayload = `${prefix}${"x".repeat(paddingLength)}${suffix}`;
    expect(new TextEncoder().encode(exactLimitPayload).byteLength).toBe(512_000);

    const resValid = await worker.fetch(
      new Request("https://prismoar.example.com/api/threads/import-json", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": "512000",
          Origin: "https://prismoar.example.com",
          Cookie: `__Host-session=session_token_import_0123456789abcdef; __Host-csrf=${csrfToken}`,
          "X-CSRF-Token": csrfToken,
        },
        body: exactLimitPayload,
      }),
      env,
    );
    expect(resValid.status).toBe(201);

    // Empty body preserves HTTP 400 INVALID_IMPORT_SIZE.
    const resEmpty = await worker.fetch(
      new Request("https://prismoar.example.com/api/threads/import-json", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://prismoar.example.com",
          Cookie: `__Host-session=session_token_import_0123456789abcdef; __Host-csrf=${csrfToken}`,
          "X-CSRF-Token": csrfToken,
        },
        body: "",
      }),
      env,
    );
    expect(resEmpty.status).toBe(400);
    const emptyBody = (await resEmpty.json()) as ApiEnvelope<null>;
    expect(emptyBody.responseCode).toBe("INVALID_IMPORT_SIZE");
  });
});
