import { describe, expect, it } from "vitest";
import type { ApiEnvelope } from "../../src/shared/api-envelope.js";
import { sha256Hex } from "../../src/worker/crypto.js";
import worker from "../../src/worker/index.js";

function createAdminMockDb(csrfHash: string) {
  const executedSql: string[] = [];

  const db = {
    prepare(sql: string) {
      const stmt = {
        sql,
        bind() {
          return stmt;
        },
        async first<T>() {
          executedSql.push(sql);
          if (sql.includes("FROM sessions s")) {
            return {
              token_hash: "tok_admin_1",
              user_id: "usr_admin_1",
              csrf_hash: csrfHash,
              preview_role: null,
              expires_at: Date.now() + 60_000,
              display_name: "Admin",
              avatar_url: null,
              is_admin: 1,
            } as unknown as T;
          }
          return null;
        },
        async all<T>() {
          executedSql.push(sql);
          return { results: [] as T[] };
        },
        async run() {
          executedSql.push(sql);
          return { meta: { changes: 1 } };
        },
      };
      return stmt;
    },
    async batch(stmts: D1PreparedStatement[]) {
      for (const s of stmts) {
        executedSql.push((s as unknown as { sql: string }).sql);
      }
      return stmts.map(() => ({ success: true, results: [], meta: {} }));
    },
  } as unknown as D1Database;

  return { db, executedSql };
}

describe("bounded JSON body parsing and SQL LIMIT bounds", () => {
  it("rejects oversized Content-Length and chunked streams with 413 PAYLOAD_TOO_LARGE", async () => {
    const csrfToken = "csrf-bounded-json-123456";
    const csrfHash = await sha256Hex(csrfToken);
    const { db } = createAdminMockDb(csrfHash);
    const env = {
      APP_ORIGIN: "https://prismoar.example.com",
      ENVIRONMENT: "production",
      DB: db,
    };

    // 1. Oversized Content-Length on POST /api/threads (8 KiB cap).
    const resContentLength = await worker.fetch(
      new Request("https://prismoar.example.com/api/threads", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": "99999",
          Origin: "https://prismoar.example.com",
          Cookie: `__Host-session=session_token_bounded_0123456789abcdef; __Host-csrf=${csrfToken}`,
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({ mode: "guided_chat" }),
      }),
      env,
    );
    expect(resContentLength.status).toBe(413);
    const clBody = (await resContentLength.json()) as ApiEnvelope<null>;
    expect(clBody.responseCode).toBe("PAYLOAD_TOO_LARGE");

    // 2. Chunked stream without Content-Length exceeding 8 KiB cap.
    let cancelled = false;
    let chunksSent = 0;
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksSent += 1;
        controller.enqueue(new Uint8Array(4096).fill(97));
      },
      cancel() {
        cancelled = true;
      },
    });

    const streamReq = new Request("https://prismoar.example.com/api/threads", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://prismoar.example.com",
        Cookie: `__Host-session=session_token_bounded_0123456789abcdef; __Host-csrf=${csrfToken}`,
        "X-CSRF-Token": csrfToken,
      },
      body: oversizedStream,
      // @ts-expect-error duplex is required by Node/Undici for streaming request bodies
      duplex: "half",
    });

    const resStream = await worker.fetch(streamReq, env);
    expect(resStream.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(chunksSent).toBeLessThanOrEqual(4);

    // 3. Malformed JSON falls back to null so route validation preserves existing behavior.
    const resMalformed = await worker.fetch(
      new Request("https://prismoar.example.com/api/admin/admins", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://prismoar.example.com",
          Cookie: `__Host-session=session_token_bounded_0123456789abcdef; __Host-csrf=${csrfToken}`,
          "X-CSRF-Token": csrfToken,
        },
        body: "{not-valid-json",
      }),
      env,
    );
    expect(resMalformed.status).toBe(400);
  });

  it("rejects contentMd longer than 64000 characters on POST /api/admin/prompts/:slug/versions", async () => {
    const csrfToken = "csrf-prompt-cap-123456";
    const csrfHash = await sha256Hex(csrfToken);
    const { db } = createAdminMockDb(csrfHash);

    const res = await worker.fetch(
      new Request("https://prismoar.example.com/api/admin/prompts/chat.system/versions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://prismoar.example.com",
          Cookie: `__Host-session=session_token_bounded_0123456789abcdef; __Host-csrf=${csrfToken}`,
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({ contentMd: "x".repeat(64_001) }),
      }),
      {
        APP_ORIGIN: "https://prismoar.example.com",
        ENVIRONMENT: "production",
        DB: db,
      },
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as ApiEnvelope<null>;
    expect(body.responseCode).toBe("INVALID_PROMPT");
  });

  it("applies explicit SQL LIMIT clauses on admin list routes and /api/me/identities", async () => {
    const csrfHash = await sha256Hex("unused");
    const envBase = {
      APP_ORIGIN: "https://prismoar.example.com",
      ENVIRONMENT: "production",
    };

    const routeExpectations: ReadonlyArray<{
      path: string;
      expectedLimit: string;
      forbiddenSubstring?: string;
    }> = [
      { path: "/api/admin/prompts", expectedLimit: "LIMIT 100" },
      { path: "/api/admin/settings", expectedLimit: "LIMIT 200" },
      { path: "/api/admin/secrets", expectedLimit: "LIMIT 200" },
      {
        path: "/api/admin/observability/destinations",
        expectedLimit: "LIMIT 100",
        forbiddenSubstring: "headers_json",
      },
      { path: "/api/admin/admins", expectedLimit: "LIMIT 200" },
      { path: "/api/me/identities", expectedLimit: "LIMIT 20" },
    ];

    for (const check of routeExpectations) {
      const { db, executedSql } = createAdminMockDb(csrfHash);
      const res = await worker.fetch(
        new Request(`https://prismoar.example.com${check.path}`, {
          headers: { Cookie: "__Host-session=session_token_bounded_0123456789abcdef" },
        }),
        { ...envBase, DB: db },
      );
      expect(res.status, check.path).toBe(200);
      const listSql = executedSql[1] ?? "";
      expect(listSql, check.path).toContain(check.expectedLimit);
      if (check.forbiddenSubstring !== undefined) {
        expect(listSql, check.path).not.toContain(check.forbiddenSubstring);
        expect(listSql, check.path).not.toContain("resource_attrs_json");
      }
    }
  });

  it("returns 413 PAYLOAD_TOO_LARGE when reader.cancel() throws on an oversized stream and 400 INVALID_REQUEST_BODY when reader.read() throws", async () => {
    const csrfToken = "csrf-stream-errors-123456";
    const csrfHash = await sha256Hex(csrfToken);
    const { db } = createAdminMockDb(csrfHash);
    const env = {
      APP_ORIGIN: "https://prismoar.example.com",
      ENVIRONMENT: "production",
      DB: db,
    };

    // 1. Oversized stream whose cancel() throws must still return 413 PAYLOAD_TOO_LARGE.
    let cancelAttempted = false;
    const cancelThrowingStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(5 * 1024).fill(97));
      },
      cancel() {
        cancelAttempted = true;
        throw new Error("cancel failed after client disconnect");
      },
    });
    const resCancelErr = await worker.fetch(
      new Request("https://prismoar.example.com/api/threads", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://prismoar.example.com",
          Cookie: `__Host-session=session_token_bounded_0123456789abcdef; __Host-csrf=${csrfToken}`,
          "X-CSRF-Token": csrfToken,
        },
        body: cancelThrowingStream,
        // @ts-expect-error duplex is required by Node/Undici for streaming request bodies
        duplex: "half",
      }),
      env,
    );
    expect(cancelAttempted).toBe(true);
    expect(resCancelErr.status).toBe(413);
    const cancelBody = (await resCancelErr.json()) as ApiEnvelope<null>;
    expect(cancelBody.responseCode).toBe("PAYLOAD_TOO_LARGE");

    // 2. Stream whose read() throws mid-stream must return 400 INVALID_REQUEST_BODY (not empty 201).
    let pulled = false;
    const readThrowingStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!pulled) {
          pulled = true;
          controller.enqueue(new Uint8Array([123]));
          return;
        }
        controller.error(new Error("connection reset mid-body"));
      },
    });
    const resReadErr = await worker.fetch(
      new Request("https://prismoar.example.com/api/threads", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://prismoar.example.com",
          Cookie: `__Host-session=session_token_bounded_0123456789abcdef; __Host-csrf=${csrfToken}`,
          "X-CSRF-Token": csrfToken,
        },
        body: readThrowingStream,
        // @ts-expect-error duplex is required by Node/Undici for streaming request bodies
        duplex: "half",
      }),
      env,
    );
    expect(resReadErr.status).toBe(400);
    const readBody = (await resReadErr.json()) as ApiEnvelope<null>;
    expect(readBody.responseCode).toBe("INVALID_REQUEST_BODY");
  });

  it("readBoundedFormData enforces Content-Length, cancels oversized chunked streams even if cancel() throws, and returns 400 INVALID_MULTIPART on malformed input", async () => {
    const csrfToken = "csrf-bounded-formdata-123456";
    const csrfHash = await sha256Hex(csrfToken);
    const { db } = createAdminMockDb(csrfHash);
    const env = {
      APP_ORIGIN: "https://prismoar.example.com",
      ENVIRONMENT: "production",
      DB: db,
    };
    const baseHeaders = {
      Origin: "https://prismoar.example.com",
      Cookie: `__Host-session=session_token_bounded_0123456789abcdef; __Host-csrf=${csrfToken}`,
      "X-CSRF-Token": csrfToken,
    };

    // 1. Oversized Content-Length -> 413 PAYLOAD_TOO_LARGE
    const clRes = await worker.fetch(
      new Request("https://prismoar.example.com/api/doc-intel/jobs", {
        method: "POST",
        headers: {
          ...baseHeaders,
          "Content-Type": "multipart/form-data; boundary=----TestBoundary",
          "Content-Length": String(22 * 1024 * 1024),
        },
        body: "tiny",
      }),
      env,
    );
    expect(clRes.status).toBe(413);
    expect(((await clRes.json()) as ApiEnvelope<null>).responseCode).toBe("PAYLOAD_TOO_LARGE");

    // 2. Oversized chunked stream whose cancel() throws still returns 413 PAYLOAD_TOO_LARGE
    const boundary = "----TestCancelThrowBoundary";
    let cancelAttempted = false;
    let chunksSent = 0;
    const cancelThrowingMultipart = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunksSent === 0) {
          controller.enqueue(
            new TextEncoder().encode(
              `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7\n`,
            ),
          );
        }
        chunksSent += 1;
        controller.enqueue(new Uint8Array(2 * 1024 * 1024).fill(65));
      },
      cancel() {
        cancelAttempted = true;
        throw new Error("cancel failed after disconnect");
      },
    });
    const streamRes = await worker.fetch(
      new Request("https://prismoar.example.com/api/doc-intel/jobs", {
        method: "POST",
        headers: {
          ...baseHeaders,
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
        },
        body: cancelThrowingMultipart,
        // @ts-expect-error duplex is required by Node/Undici for streaming request bodies
        duplex: "half",
      }),
      env,
    );
    expect(streamRes.status).toBe(413);
    expect(cancelAttempted).toBe(true);
    expect(chunksSent).toBeLessThanOrEqual(13);
    expect(((await streamRes.json()) as ApiEnvelope<null>).responseCode).toBe("PAYLOAD_TOO_LARGE");

    // 3. Missing body / malformed multipart -> 400 INVALID_MULTIPART
    const nullBodyRes = await worker.fetch(
      new Request("https://prismoar.example.com/api/doc-intel/jobs", {
        method: "POST",
        headers: {
          ...baseHeaders,
          "Content-Type": "multipart/form-data; boundary=----MissingBody",
        },
      }),
      env,
    );
    expect(nullBodyRes.status).toBe(400);
    expect(((await nullBodyRes.json()) as ApiEnvelope<null>).responseCode).toBe(
      "INVALID_MULTIPART",
    );
  });
});
