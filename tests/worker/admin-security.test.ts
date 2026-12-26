import { afterEach, describe, expect, it, vi } from "vitest";
import { CSRF_COOKIE, SESSION_COOKIE } from "../../src/worker/auth.js";
import { sha256Hex } from "../../src/worker/crypto.js";
import type { AppEnv } from "../../src/worker/env.js";
import worker from "../../src/worker/index.js";

interface AuditRow {
  id: string;
  scope: "admin" | "user";
  actor_user_id: string;
  actor_role: string;
  actor_display: string;
  action: string;
  resource_type: string;
  resource_id: string | null;
  summary: string;
  diff_json: string | null;
  request_id: string | null;
  created_at: number;
}

interface AdminMockState {
  readonly sessionTokenHash: string;
  readonly csrfHash: string;
  readonly settings: Map<string, string>;
  readonly auditLogs: AuditRow[];
  readonly requestLogs: Map<string, Record<string, unknown>>;
  readonly otlpDestinations: Map<string, Record<string, unknown>>;
}

function createAdminMockDb(state: AdminMockState): D1Database {
  const execute = async (
    sql: string,
    params: readonly unknown[],
  ): Promise<{ results: unknown[]; meta: { changes: number } }> => {
    const normalized = sql.replace(/\s+/g, " ").trim();

    if (normalized.startsWith("SELECT s.token_hash, s.user_id, s.csrf_hash")) {
      const tokenHash = String(params[0] ?? "");
      if (tokenHash === state.sessionTokenHash) {
        return {
          results: [
            {
              token_hash: state.sessionTokenHash,
              user_id: "usr_admin_1",
              csrf_hash: state.csrfHash,
              preview_role: null,
              expires_at: Date.now() + 60_000,
              display_name: "Admin User",
              avatar_url: null,
              is_admin: 1,
            },
          ],
          meta: { changes: 0 },
        };
      }
      return { results: [], meta: { changes: 0 } };
    }

    if (normalized.startsWith("SELECT 1 AS is_admin FROM user_identities")) {
      return { results: [{ is_admin: 1 }], meta: { changes: 0 } };
    }

    if (normalized.startsWith("INSERT INTO app_settings")) {
      state.settings.set(String(params[0] ?? ""), String(params[1] ?? ""));
      return { results: [], meta: { changes: 1 } };
    }

    if (normalized.startsWith("INSERT INTO audit_logs")) {
      state.auditLogs.unshift({
        id: String(params[0] ?? ""),
        scope: (params[1] as "admin" | "user") ?? "admin",
        actor_user_id: String(params[2] ?? ""),
        actor_role: String(params[3] ?? ""),
        actor_display: String(params[4] ?? ""),
        action: String(params[5] ?? ""),
        resource_type: String(params[6] ?? ""),
        resource_id: params[7] !== null && params[7] !== undefined ? String(params[7]) : null,
        summary: String(params[8] ?? ""),
        diff_json: params[9] !== null && params[9] !== undefined ? String(params[9]) : null,
        request_id: params[10] !== null && params[10] !== undefined ? String(params[10]) : null,
        created_at: Number(params[11] ?? Date.now()),
      });
      return { results: [], meta: { changes: 1 } };
    }

    if (normalized.startsWith("SELECT id, scope, actor_user_id, actor_role, actor_display")) {
      const limit = Number(params[0] ?? 100);
      return {
        results: state.auditLogs.filter((r) => r.scope === "admin").slice(0, limit),
        meta: { changes: 0 },
      };
    }

    if (normalized.startsWith("SELECT request_id, trace_id, route, method")) {
      const lookupId = String(params[0] ?? "");
      const row = state.requestLogs.get(lookupId);
      return { results: row !== undefined ? [row] : [], meta: { changes: 0 } };
    }

    if (normalized.startsWith("INSERT INTO otlp_destinations")) {
      const id = String(params[0] ?? "");
      state.otlpDestinations.set(id, {
        id,
        name: String(params[1] ?? ""),
        enabled: Number(params[2] ?? 1),
        endpoint_url: String(params[3] ?? ""),
        auth_header_name: String(params[4] ?? "Authorization"),
      });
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
        const res = await execute(sql, params);
        return res.results[0] ?? null;
      },
      all: async () => {
        const res = await execute(sql, params);
        return { success: true, results: res.results, meta: res.meta };
      },
      run: async () => {
        const res = await execute(sql, params);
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
        const res = await execute(raw.sql, raw.params);
        out.push({ success: true, results: res.results, meta: res.meta });
      }
      return out as unknown as D1Result[];
    },
  } as unknown as D1Database;
}

describe("admin route security hardening", () => {
  const appOrigin = "https://prismoar.example.com";
  const sessionToken = "admin-session-token-0123456789abcdef";
  const csrfToken = "admin-csrf-token-0123456789abcdef";

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function setupAdminHarness(): Promise<{
    readonly state: AdminMockState;
    readonly env: AppEnv;
    readonly headers: Record<string, string>;
  }> {
    const [sessionTokenHash, csrfHash] = await Promise.all([
      sha256Hex(sessionToken),
      sha256Hex(csrfToken),
    ]);
    const state: AdminMockState = {
      sessionTokenHash,
      csrfHash,
      settings: new Map(),
      auditLogs: [],
      requestLogs: new Map(),
      otlpDestinations: new Map(),
    };
    const env: AppEnv = {
      DB: createAdminMockDb(state),
      APP_ORIGIN: appOrigin,
      ENVIRONMENT: "production",
    };
    const headers: Record<string, string> = {
      Origin: appOrigin,
      "Content-Type": "application/json",
      "X-CSRF-Token": csrfToken,
      Cookie: `${SESSION_COOKIE}=${sessionToken}; ${CSRF_COOKIE}=${csrfToken}`,
    };
    return { state, env, headers };
  }

  it("rejects trailing-dot, .local, .internal, and single-label OTLP destinations with HTTP 400 and 0 fetch calls", async () => {
    const { state, env, headers } = await setupAdminHarness();
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const blockedUrls = [
      "https://localhost./v1/traces",
      "https://sub.localhost./v1/traces",
      "https://api.local./v1/traces",
      "https://metadata.google.internal/v1/traces",
      "https://service.internal/v1/traces",
      "https://intranet/v1/traces",
    ];

    for (const url of blockedUrls) {
      const res = await worker.fetch(
        new Request(`${appOrigin}/api/admin/observability/destinations`, {
          method: "POST",
          headers,
          body: JSON.stringify({ name: "check", endpointUrl: url }),
        }),
        env,
      );
      expect(res.status, url).toBe(400);
      const body = (await res.json()) as { responseCode: string };
      expect(body.responseCode, url).toBe("UNSAFE_ENDPOINT_URL");
    }

    expect(state.otlpDestinations.size).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("validates postgres_sync.http_endpoint on PATCH and allows clearing with empty string or null", async () => {
    const { state, env, headers } = await setupAdminHarness();

    const unsafeUrls = [
      "http://127.0.0.1:8080/wal",
      "https://localhost./wal",
      "https://metadata.google.internal/wal",
      "https://intranet/wal",
      "https://100.64.0.1./wal",
    ];

    for (const url of unsafeUrls) {
      const res = await worker.fetch(
        new Request(`${appOrigin}/api/admin/settings/postgres_sync.http_endpoint`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ value: url }),
        }),
        env,
      );
      expect(res.status, url).toBe(400);
      const body = (await res.json()) as { responseCode: string };
      expect(body.responseCode, url).toBe("UNSAFE_ENDPOINT_URL");
    }
    expect(state.settings.has("postgres_sync.http_endpoint")).toBe(false);
    expect(state.auditLogs).toHaveLength(0);

    const nonStringRes = await worker.fetch(
      new Request(`${appOrigin}/api/admin/settings/postgres_sync.http_endpoint`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ value: 12345 }),
      }),
      env,
    );
    expect(nonStringRes.status).toBe(400);
    const nonStringBody = (await nonStringRes.json()) as { responseCode: string };
    expect(nonStringBody.responseCode).toBe("INVALID_SETTING");

    const validRes = await worker.fetch(
      new Request(`${appOrigin}/api/admin/settings/postgres_sync.http_endpoint`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ value: "  https://archive.example.com/wal  " }),
      }),
      env,
    );
    expect(validRes.status).toBe(200);
    expect(state.settings.get("postgres_sync.http_endpoint")).toBe(
      JSON.stringify("https://archive.example.com/wal"),
    );

    const clearEmptyRes = await worker.fetch(
      new Request(`${appOrigin}/api/admin/settings/postgres_sync.http_endpoint`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ value: "   " }),
      }),
      env,
    );
    expect(clearEmptyRes.status).toBe(200);
    expect(state.settings.get("postgres_sync.http_endpoint")).toBe(JSON.stringify(""));

    const clearNullRes = await worker.fetch(
      new Request(`${appOrigin}/api/admin/settings/postgres_sync.http_endpoint`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ value: null }),
      }),
      env,
    );
    expect(clearNullRes.status).toBe(200);
  });

  it("redacts sensitive setting keys, compound keys, and deep nested secrets in audit logs", async () => {
    const { env, headers } = await setupAdminHarness();

    await worker.fetch(
      new Request(`${appOrigin}/api/admin/settings/postgres_sync.token`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ value: "INERT_CANARY_RAW_SETTING_TOKEN" }),
      }),
      env,
    );

    await worker.fetch(
      new Request(`${appOrigin}/api/admin/settings/test.compound`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          value: {
            secret_value: "INERT_CANARY_SETTING_SECRET_4",
            access_token: "INERT_CANARY_ACCESS_TOKEN_5",
            sarvam_api_key: "INERT_CANARY_SARVAM_KEY",
            authHeaderValue: "Bearer INERT_CANARY_HEADER",
            d1: {
              d2: {
                d3: {
                  d4: {
                    d5: {
                      d6: {
                        token: "INERT_CANARY_DEEP_TOKEN_6",
                        authorization: "Bearer INERT_CANARY_DEEP_AUTH",
                      },
                    },
                  },
                },
              },
            },
          },
        }),
      }),
      env,
    );

    const auditRes = await worker.fetch(
      new Request(`${appOrigin}/api/admin/audit-logs`, {
        method: "GET",
        headers: { Cookie: headers["Cookie"] ?? "" },
      }),
      env,
    );
    expect(auditRes.status).toBe(200);
    const auditText = await auditRes.text();
    expect(auditText).not.toContain("INERT_CANARY_RAW_SETTING_TOKEN");
    expect(auditText).not.toContain("INERT_CANARY_SETTING_SECRET_4");
    expect(auditText).not.toContain("INERT_CANARY_ACCESS_TOKEN_5");
    expect(auditText).not.toContain("INERT_CANARY_SARVAM_KEY");
    expect(auditText).not.toContain("INERT_CANARY_HEADER");
    expect(auditText).not.toContain("INERT_CANARY_DEEP_TOKEN_6");
    expect(auditText).not.toContain("INERT_CANARY_DEEP_AUTH");
  });

  it("parses and redacts request_logs.debug_json and fails closed on malformed JSON", async () => {
    const { state, env, headers } = await setupAdminHarness();

    state.requestLogs.set("req_debug_test_1", {
      request_id: "req_debug_test_1",
      trace_id: "trace_1",
      route: "/api/threads",
      method: "POST",
      user_id: "usr_1",
      actual_role: "user",
      effective_role: "user",
      status_code: 500,
      response_code: "INTERNAL_ERROR",
      latency_ms: 45,
      debug_json: JSON.stringify({
        authorization: "Bearer INERT_CANARY_DEBUG_BEARER_1",
        "x-sarvam-key": "INERT_CANARY_DEBUG_SARVAM_KEY_2",
        nested: { cookie: "INERT_CANARY_DEBUG_COOKIE_3" },
        stack: "Error: INERT_CANARY_STACK_4\n    at handler (src/worker/index.ts:1:1)",
        safe_field: "visible",
      }),
      created_at: 1700000000000,
    });

    state.requestLogs.set("req_debug_malformed_2", {
      request_id: "req_debug_malformed_2",
      trace_id: "trace_2",
      route: "/api/threads",
      method: "POST",
      user_id: "usr_1",
      actual_role: "user",
      effective_role: "user",
      status_code: 500,
      response_code: "INTERNAL_ERROR",
      latency_ms: 12,
      debug_json: "{malformed raw secret INERT_CANARY_MALFORMED_5",
      created_at: 1700000000001,
    });

    const res1 = await worker.fetch(
      new Request(`${appOrigin}/api/admin/debug/req_debug_test_1`, {
        method: "GET",
        headers: { Cookie: headers["Cookie"] ?? "" },
      }),
      env,
    );
    expect(res1.status).toBe(200);
    const text1 = await res1.text();
    expect(text1).not.toContain("INERT_CANARY_DEBUG_BEARER_1");
    expect(text1).not.toContain("INERT_CANARY_DEBUG_SARVAM_KEY_2");
    expect(text1).not.toContain("INERT_CANARY_DEBUG_COOKIE_3");
    expect(text1).not.toContain("INERT_CANARY_STACK_4");
    expect(text1).toContain("visible");

    const res2 = await worker.fetch(
      new Request(`${appOrigin}/api/admin/debug/req_debug_malformed_2`, {
        method: "GET",
        headers: { Cookie: headers["Cookie"] ?? "" },
      }),
      env,
    );
    expect(res2.status).toBe(200);
    const text2 = await res2.text();
    expect(text2).not.toContain("INERT_CANARY_MALFORMED_5");
    const body2 = JSON.parse(text2) as { data: { debug_json: string } };
    expect(body2.data.debug_json).toBe("[REDACTED]");
  });
});
