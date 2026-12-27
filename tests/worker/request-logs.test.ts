import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../../src/worker/crypto.js";
import type { AppEnv } from "../../src/worker/env.js";
import { getResponseCode } from "../../src/worker/http-utils.js";
import worker, { extractResponseCode, writeRequestLog } from "../../src/worker/index.js";
import { createSqliteD1Harness } from "./helpers/sqlite-d1.js";

const ORIGIN = "https://prismoar.example.com";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("request_logs persistence and prefix debug lookup", () => {
  it("persists redacted request logs via ctx.waitUntil without cloning jsonResponse and matches 8-char prefix via PK range seek", async () => {
    const harness = createSqliteD1Harness();
    try {
      const now = Date.now();
      const rawSession = "admin_debug_session_token_001";
      const rawCsrf = "admin_debug_csrf_token_001";
      const [tokenHash, csrfHash] = await Promise.all([
        sha256Hex(rawSession),
        sha256Hex(rawCsrf),
      ]);
      harness.sqlite
        .prepare(`INSERT INTO users (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)`)
        .run("usr_admin_dbg", "Admin", now, now);
      harness.sqlite
        .prepare(
          `INSERT INTO user_identities (provider, provider_user_id, user_id, created_at) VALUES (?, ?, ?, ?)`,
        )
        .run("discord", "100001", "usr_admin_dbg", now);
      harness.sqlite
        .prepare(
          `INSERT INTO admin_allowlist (provider, provider_user_id, created_at) VALUES (?, ?, ?)`,
        )
        .run("discord", "100001", now);
      harness.sqlite
        .prepare(
          `INSERT INTO sessions (token_hash, user_id, csrf_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`,
        )
        .run(tokenHash, "usr_admin_dbg", csrfHash, now + 86_400_000, now);

      const env: AppEnv = { DB: harness.db, APP_ORIGIN: ORIGIN };

      await writeRequestLog(harness.db, {
        requestId: "0acf61d4-1111-4222-8333-444455556666",
        route: "/api/threads/thr_1/turn",
        method: "POST",
        userId: "usr_admin_dbg",
        actualRole: "admin",
        effectiveRole: "admin",
        statusCode: 502,
        responseCode: "TURN_UPSTREAM_FAILED",
        latencyMs: 1234,
        debugInfo: { errorName: "TimeoutError", apiKey: "sk_should_redact_123456" },
        createdAt: now,
      });

      // Lowercase prefix match.
      const debugRes = await worker.fetch(
        new Request(`${ORIGIN}/api/admin/debug/0acf61d4`, {
          method: "GET",
          headers: { Cookie: `__Host-session=${rawSession}` },
        }),
        env,
      );
      expect(debugRes.status).toBe(200);
      const body = (await debugRes.json()) as {
        data: { response_code: string; debug_json: { errorName: string; apiKey: string } };
      };
      expect(body.data.response_code).toBe("TURN_UPSTREAM_FAILED");
      expect(body.data.debug_json.errorName).toBe("TimeoutError");
      expect(body.data.debug_json.apiKey).toBe("[REDACTED]");

      // Uppercase prefix matches lowercase UUID in 1 lookup.
      const upperRes = await worker.fetch(
        new Request(`${ORIGIN}/api/admin/debug/0ACF61D4`, {
          method: "GET",
          headers: { Cookie: `__Host-session=${rawSession}` },
        }),
        env,
      );
      expect(upperRes.status).toBe(200);
      const upperBody = (await upperRes.json()) as { data: { request_id: string } };
      expect(upperBody.data.request_id).toBe("0acf61d4-1111-4222-8333-444455556666");

      // Mixed-case custom X-Request-Id matches via exact-case fallback.
      await writeRequestLog(harness.db, {
        requestId: "AbCdEf12-9999-4000-8000-000000000002",
        route: "/api/threads",
        method: "POST",
        userId: "usr_admin_dbg",
        actualRole: "admin",
        effectiveRole: "admin",
        statusCode: 201,
        responseCode: "OK",
        latencyMs: 12,
        debugInfo: undefined,
        createdAt: now,
      });
      const mixedRes = await worker.fetch(
        new Request(`${ORIGIN}/api/admin/debug/AbCdEf12`, {
          method: "GET",
          headers: { Cookie: `__Host-session=${rawSession}` },
        }),
        env,
      );
      expect(mixedRes.status).toBe(200);
      const mixedBody = (await mixedRes.json()) as { data: { request_id: string } };
      expect(mixedBody.data.request_id).toBe("AbCdEf12-9999-4000-8000-000000000002");

      // Exclusive upper-bound exclusion: searching 0acf61d3 does not match 0acf61d4.
      const boundMissRes = await worker.fetch(
        new Request(`${ORIGIN}/api/admin/debug/0acf61d3`, {
          method: "GET",
          headers: { Cookie: `__Host-session=${rawSession}` },
        }),
        env,
      );
      expect(boundMissRes.status).toBe(404);

      // EXPLAIN QUERY PLAN confirms primary-key range seek with zero table scan.
      const planRows = harness.sqlite
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT request_id, trace_id, route, method, user_id, actual_role, effective_role,
                  status_code, response_code, latency_ms, debug_json, created_at
           FROM request_logs
           WHERE request_id >= ?1 AND request_id < ?2
           ORDER BY request_id ASC
           LIMIT 1`,
        )
        .all("0acf61d4", "0acf61d5") as Array<{ detail: string }>;
      const planText = planRows.map((r) => r.detail).join(" | ");
      expect(planText).toContain("SEARCH request_logs USING INDEX sqlite_autoindex_request_logs_1");
      expect(planText).not.toContain("SCAN request_logs");

      // Logged jsonResponse persists response_code without calling Response.prototype.clone().
      const cloneSpy = vi.spyOn(Response.prototype, "clone");
      const pending: Array<Promise<unknown>> = [];
      const mockCtx = {
        waitUntil(promise: Promise<unknown>): void {
          pending.push(promise);
        },
        passThroughOnException(): void {},
        props: {},
      } as ExecutionContext;

      const missingRes = await worker.fetch(
        new Request(`${ORIGIN}/api/does-not-exist`, {
          method: "GET",
          headers: { "X-Request-Id": "deadbeef-0000-4000-8000-000000000001" },
        }),
        env,
        mockCtx,
      );
      expect(missingRes.status).toBe(404);
      await Promise.all(pending);
      expect(cloneSpy).not.toHaveBeenCalled();

      const saved = harness.sqlite
        .prepare(`SELECT request_id, status_code, response_code FROM request_logs WHERE request_id = ?`)
        .get("deadbeef-0000-4000-8000-000000000001") as
        | { request_id: string; status_code: number; response_code: string }
        | undefined;
      expect(saved).toEqual({
        request_id: "deadbeef-0000-4000-8000-000000000001",
        status_code: 404,
        response_code: "NOT_FOUND",
      });

      // Fallback path: raw JSON Response built outside jsonResponse has no WeakMap entry and extracts via extractResponseCode.
      const rawJsonRes = new Response(JSON.stringify({ responseCode: "RAW_CUSTOM_CODE" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
      expect(getResponseCode(rawJsonRes)).toBeUndefined();
      await expect(extractResponseCode(rawJsonRes)).resolves.toBe("RAW_CUSTOM_CODE");
    } finally {
      harness.close();
    }
  });
});
