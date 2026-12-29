/// <reference types="node" />
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiEnvelope } from "../../src/shared/api-envelope.js";
import { CSRF_COOKIE, SESSION_COOKIE } from "../../src/worker/auth.js";
import { encryptWithAad, sha256Hex } from "../../src/worker/crypto.js";
import type { AppEnv } from "../../src/worker/env.js";
import worker from "../../src/worker/index.js";
import { createSqliteD1Harness, type SqliteD1Harness } from "./helpers/sqlite-d1.js";

const FTS5_MIGRATION_SQL = readFileSync(
  resolve(process.cwd(), "migrations/0003_fts5_external_content_and_indexes.sql"),
  "utf8",
);

const ORIGIN = "https://prismoar.example.com";
const TEST_ENCRYPTION_KEY = btoa("0123456789abcdef0123456789abcdef");

interface RpcCounts {
  sessionQueries: number;
  postSessionStandaloneReads: number;
  postSessionStandaloneWrites: number;
  postSessionBatches: number;
}

interface CountingD1 {
  readonly db: D1Database;
  readonly counts: RpcCounts;
  reset(): void;
  totalPostSessionRoundTrips(): number;
  totalPostSessionWriteRoundTrips(): number;
}

function isWriteSql(sql: string): boolean {
  const trimmed = sql.trimStart().toUpperCase();
  return (
    trimmed.startsWith("INSERT") ||
    trimmed.startsWith("UPDATE") ||
    trimmed.startsWith("DELETE")
  );
}

function wrapCountingD1(innerDb: D1Database): CountingD1 {
  const rawByWrapped = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const counts: RpcCounts = {
    sessionQueries: 0,
    postSessionStandaloneReads: 0,
    postSessionStandaloneWrites: 0,
    postSessionBatches: 0,
  };

  const recordStandalone = (sql: string): void => {
    if (sql.includes("FROM sessions")) {
      counts.sessionQueries += 1;
      return;
    }
    if (isWriteSql(sql)) {
      counts.postSessionStandaloneWrites += 1;
    } else {
      counts.postSessionStandaloneReads += 1;
    }
  };

  const wrapStmt = (raw: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const wrapped: D1PreparedStatement = {
      bind(...values: unknown[]): D1PreparedStatement {
        const boundRaw = raw.bind(...values);
        return wrapStmt(boundRaw, sql);
      },
      async first<T = unknown>(colName?: string): Promise<T | null> {
        recordStandalone(sql);
        if (colName !== undefined) {
          return raw.first<T>(colName);
        }
        return raw.first<T>();
      },
      async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        recordStandalone(sql);
        return raw.run<T>();
      },
      async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        recordStandalone(sql);
        return raw.all<T>();
      },
      async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[] | [string[], ...T[]]> {
        recordStandalone(sql);
        if (options?.columnNames === true) {
          return raw.raw<T>({ columnNames: true });
        }
        return raw.raw<T>({ columnNames: false });
      },
    } as D1PreparedStatement;
    rawByWrapped.set(wrapped, raw);
    return wrapped;
  };

  const db: D1Database = {
    prepare(query: string): D1PreparedStatement {
      return wrapStmt(innerDb.prepare(query), query);
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      counts.postSessionBatches += 1;
      const unwrapped = statements.map((stmt) => rawByWrapped.get(stmt) ?? stmt);
      return innerDb.batch<T>(unwrapped);
    },
    exec(query: string): Promise<D1ExecResult> {
      return innerDb.exec(query);
    },
    withSession(constraintOrBookmark?: D1SessionBookmark | D1SessionConstraint): D1DatabaseSession {
      return innerDb.withSession(constraintOrBookmark);
    },
    dump(): Promise<ArrayBuffer> {
      return innerDb.dump();
    },
  };

  return {
    db,
    counts,
    reset(): void {
      counts.sessionQueries = 0;
      counts.postSessionStandaloneReads = 0;
      counts.postSessionStandaloneWrites = 0;
      counts.postSessionBatches = 0;
    },
    totalPostSessionRoundTrips(): number {
      return (
        counts.postSessionStandaloneReads +
        counts.postSessionStandaloneWrites +
        counts.postSessionBatches
      );
    },
    totalPostSessionWriteRoundTrips(): number {
      return counts.postSessionStandaloneWrites + counts.postSessionBatches;
    },
  };
}

interface SeededAuth {
  readonly userId: string;
  readonly cookieHeader: string;
  readonly csrfToken: string;
}

async function seedUser(
  harness: SqliteD1Harness,
  options: {
    readonly userId: string;
    readonly identities: ReadonlyArray<{ readonly provider: string; readonly providerUserId: string }>;
    readonly admins?: ReadonlyArray<{ readonly provider: string; readonly providerUserId: string }>;
  },
): Promise<SeededAuth> {
  const now = Date.now();
  const sessionToken = `sess_${options.userId}_0123456789abcdef`;
  const csrfToken = `csrf_${options.userId}_0123456789abcdef`;
  const [sessionHash, csrfHash] = await Promise.all([
    sha256Hex(sessionToken),
    sha256Hex(csrfToken),
  ]);

  harness.sqlite
    .prepare(`INSERT INTO users (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)`)
    .run(options.userId, `User ${options.userId}`, now, now);

  for (const identity of options.identities) {
    harness.sqlite
      .prepare(
        `INSERT INTO user_identities (user_id, provider, provider_user_id, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(
        options.userId,
        identity.provider,
        identity.providerUserId,
        now,
      );
  }

  for (const admin of options.admins ?? []) {
    harness.sqlite
      .prepare(
        `INSERT INTO admin_allowlist (provider, provider_user_id, note, added_by, created_at)
         VALUES (?, ?, 'seed', ?, ?)`,
      )
      .run(admin.provider, admin.providerUserId, options.userId, now);
  }

  harness.sqlite
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, csrf_hash, preview_role, expires_at, created_at)
       VALUES (?, ?, ?, NULL, ?, ?)`,
    )
    .run(sessionHash, options.userId, csrfHash, now + 86_400_000, now);

  return {
    userId: options.userId,
    cookieHeader: `${SESSION_COOKIE}=${sessionToken}; ${CSRF_COOKIE}=${csrfToken}`,
    csrfToken,
  };
}

function makeRequest(
  auth: SeededAuth,
  method: string,
  path: string,
  body?: unknown,
): Request {
  const headers: Record<string, string> = {
    Cookie: auth.cookieHeader,
  };
  if (method !== "GET" && method !== "HEAD") {
    headers["Origin"] = ORIGIN;
    headers["X-CSRF-Token"] = auth.csrfToken;
  }
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : null,
  });
}

describe("D12: batched audit log writes across all 13 mutation routes", () => {
  it("executes 1 batched write round-trip with 0 standalone writes across all 13 audited routes", async () => {
    const harness = createSqliteD1Harness();
    try {
      const counting = wrapCountingD1(harness.db);
      const auth = await seedUser(harness, {
        userId: "usr_d12_all",
        identities: [
          { provider: "github", providerUserId: "gh_1" },
          { provider: "discord", providerUserId: "dc_1" },
        ],
        admins: [
          { provider: "github", providerUserId: "gh_1" },
          { provider: "github", providerUserId: "gh_2" },
        ],
      });
      const now = Date.now();
      harness.sqlite
        .prepare(
          `INSERT INTO threads (id, user_id, title, title_source, mode, last_activity_at, expires_at, created_at)
           VALUES ('thr_d12_del', ?, 'Delete Me', 'manual', 'guided_chat', ?, ?, ?)`,
        )
        .run(auth.userId, now, now + 86_400_000, now);
      harness.sqlite
        .prepare(
          `INSERT INTO prompts (slug, title, description, active_version_id, allowed_vars_json, updated_by, updated_at)
           VALUES ('system.test', 'Test Prompt', 'Desc', NULL, '[]', ?, ?)`,
        )
        .run(auth.userId, now);

      const env: AppEnv = {
        DB: counting.db,
        APP_ORIGIN: ORIGIN,
        ENVIRONMENT: "production",
        CREDENTIAL_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
      };

      // 1. PATCH /api/me/preferences (full + partial)
      counting.reset();
      const prefFullRes = await worker.fetch(
        makeRequest(auth, "PATCH", "/api/me/preferences", {
          moderationOptOut: true,
          docIntelProvider: "azure",
        }),
        env,
      );
      expect(prefFullRes.status).toBe(200);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.counts.postSessionStandaloneWrites).toBe(0);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);

      counting.reset();
      const prefPartialRes = await worker.fetch(
        makeRequest(auth, "PATCH", "/api/me/preferences", {
          moderationOptOut: false,
        }),
        env,
      );
      expect(prefPartialRes.status).toBe(200);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.counts.postSessionStandaloneWrites).toBe(0);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);

      // 2. POST /api/settings/sarvam
      counting.reset();
      const saveByokRes = await worker.fetch(
        makeRequest(auth, "POST", "/api/settings/sarvam", {
          apiKey: "sk-sarvam-test-key-12345678",
          planTier: "payg",
        }),
        env,
      );
      expect(saveByokRes.status).toBe(200);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.counts.postSessionStandaloneWrites).toBe(0);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);

      // 3. DELETE /api/settings/sarvam
      counting.reset();
      const delByokRes = await worker.fetch(
        makeRequest(auth, "DELETE", "/api/settings/sarvam"),
        env,
      );
      expect(delByokRes.status).toBe(200);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.counts.postSessionStandaloneWrites).toBe(0);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);

      // 4. DELETE /api/me/identities/:provider
      counting.reset();
      const unlinkRes = await worker.fetch(
        makeRequest(auth, "DELETE", "/api/me/identities/discord"),
        env,
      );
      expect(unlinkRes.status).toBe(200);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.counts.postSessionStandaloneWrites).toBe(0);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);

      // 5. DELETE /api/threads/:id
      counting.reset();
      const delThreadRes = await worker.fetch(
        makeRequest(auth, "DELETE", "/api/threads/thr_d12_del"),
        env,
      );
      expect(delThreadRes.status).toBe(200);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.counts.postSessionStandaloneWrites).toBe(0);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);

      // 6. POST /api/admin/admins
      counting.reset();
      const addAdminRes = await worker.fetch(
        makeRequest(auth, "POST", "/api/admin/admins", {
          provider: "github",
          providerUserId: "gh_3",
          note: "added",
        }),
        env,
      );
      expect(addAdminRes.status).toBe(201);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.counts.postSessionStandaloneWrites).toBe(0);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);

      // 7. DELETE /api/admin/admins/:provider/:providerUserId
      counting.reset();
      const remAdminRes = await worker.fetch(
        makeRequest(auth, "DELETE", "/api/admin/admins/github/gh_3"),
        env,
      );
      expect(remAdminRes.status).toBe(200);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.counts.postSessionStandaloneWrites).toBe(0);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);

      // 8. POST /api/admin/observability/destinations (with auth & without auth)
      counting.reset();
      const createOtlpAuthRes = await worker.fetch(
        makeRequest(auth, "POST", "/api/admin/observability/destinations", {
          name: "Otlp Auth",
          endpointUrl: "https://otlp.example.com/v1/traces",
          authorization: "Bearer secret-token-0001",
        }),
        env,
      );
      expect(createOtlpAuthRes.status).toBe(201);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.counts.postSessionStandaloneWrites).toBe(0);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);
      const otlpAuthBody = (await createOtlpAuthRes.json()) as ApiEnvelope<{ id: string }>;
      const otlpAuthId = otlpAuthBody.data?.id ?? "";

      counting.reset();
      const createOtlpNoAuthRes = await worker.fetch(
        makeRequest(auth, "POST", "/api/admin/observability/destinations", {
          name: "Otlp Plain",
          endpointUrl: "https://otlp.example.com/v1/traces",
        }),
        env,
      );
      expect(createOtlpNoAuthRes.status).toBe(201);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.counts.postSessionStandaloneWrites).toBe(0);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);

      // 9. DELETE /api/admin/observability/destinations/:id
      counting.reset();
      const delOtlpRes = await worker.fetch(
        makeRequest(auth, "DELETE", `/api/admin/observability/destinations/${otlpAuthId}`),
        env,
      );
      expect(delOtlpRes.status).toBe(200);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.counts.postSessionStandaloneWrites).toBe(0);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);

      // 10. POST /api/admin/prompts/:slug/versions
      counting.reset();
      const createPromptRes = await worker.fetch(
        makeRequest(auth, "POST", "/api/admin/prompts/system.test/versions", {
          contentMd: "You are a helpful tutor.",
          changeSummary: "Initial prompt with Bearer secret-token-9999",
          publish: true,
        }),
        env,
      );
      expect(createPromptRes.status).toBe(201);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.counts.postSessionStandaloneWrites).toBe(0);
      expect(counting.counts.postSessionStandaloneReads).toBe(1); // existingPrompt check
      const promptAudit = harness.sqlite
        .prepare(
          `SELECT summary, diff_json FROM audit_logs WHERE action = 'prompt.publish' LIMIT 1`,
        )
        .get() as { summary: string; diff_json: string } | undefined;
      expect(promptAudit?.summary).toBe("Published v1 of system.test.");
      const promptDiff = JSON.parse(promptAudit?.diff_json ?? "{}") as {
        versionNumber?: number;
        changeSummary?: string;
      };
      expect(promptDiff.versionNumber).toBe(1);
      expect(promptDiff.changeSummary).toContain("[REDACTED]");
      expect(promptDiff.changeSummary).not.toContain("secret-token-9999");

      // 11. PATCH /api/admin/settings/:key
      counting.reset();
      const patchSettingRes = await worker.fetch(
        makeRequest(auth, "PATCH", "/api/admin/settings/custom.api_token", {
          value: "sensitive-raw-value",
        }),
        env,
      );
      expect(patchSettingRes.status).toBe(200);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.counts.postSessionStandaloneWrites).toBe(0);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);
      const settingAudit = harness.sqlite
        .prepare(`SELECT diff_json FROM audit_logs WHERE action = 'setting.update' LIMIT 1`)
        .get() as { diff_json: string } | undefined;
      expect(JSON.parse(settingAudit?.diff_json ?? "{}")).toEqual({
        key: "custom.api_token",
        value: "[REDACTED]",
      });

      // 12. PUT /api/admin/secrets/:key
      counting.reset();
      const putSecretRes = await worker.fetch(
        makeRequest(auth, "PUT", "/api/admin/secrets/CUSTOM_API_SECRET", {
          value: "super-secret-value-1234",
        }),
        env,
      );
      expect(putSecretRes.status).toBe(200);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.counts.postSessionStandaloneWrites).toBe(0);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);

      // 13. DELETE /api/admin/secrets/:key
      counting.reset();
      const delSecretRes = await worker.fetch(
        makeRequest(auth, "DELETE", "/api/admin/secrets/CUSTOM_API_SECRET"),
        env,
      );
      expect(delSecretRes.status).toBe(200);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.counts.postSessionStandaloneWrites).toBe(0);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);
    } finally {
      harness.close();
    }
  });

  it("writes 1 audit row on conditional delete success and 0 on 404/400 across all 5 delete routes (including thread cascades and secretless OTLP destinations)", async () => {
    const harness = createSqliteD1Harness();
    try {
      harness.sqlite.exec(FTS5_MIGRATION_SQL);
      const auth = await seedUser(harness, {
        userId: "usr_d12_cond",
        identities: [
          { provider: "github", providerUserId: "gh_c1" },
          { provider: "discord", providerUserId: "dc_c1" },
        ],
        admins: [
          { provider: "github", providerUserId: "gh_c1" },
          { provider: "github", providerUserId: "gh_c2" },
        ],
      });
      const now = Date.now();
      // Seed a thread with child messages to exercise ON DELETE CASCADE + FTS5 delete triggers.
      harness.sqlite
        .prepare(
          `INSERT INTO threads (id, user_id, title, title_source, mode, last_activity_at, expires_at, created_at)
           VALUES ('thr_cascade', ?, 'Cascade Thread', 'manual', 'guided_chat', ?, ?, ?)`,
        )
        .run(auth.userId, now, now + 86_400_000, now);
      harness.sqlite
        .prepare(
          `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
           VALUES ('msg_c1', 'thr_cascade', 'user', 'hello cascade fts trigger test', 6, ?)`,
        )
        .run(now);

      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        ENVIRONMENT: "production",
        CREDENTIAL_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
      };

      const countAudits = (action: string): number => {
        const row = harness.sqlite
          .prepare(`SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = ?`)
          .get(action) as { cnt: number };
        return row.cnt;
      };

      // 1. DELETE /api/threads/:id (missing -> 0, existing with messages -> 1)
      const missingThread = await worker.fetch(
        makeRequest(auth, "DELETE", "/api/threads/thr_missing"),
        env,
      );
      expect(missingThread.status).toBe(404);
      expect(countAudits("thread.delete")).toBe(0);

      const deletedThread = await worker.fetch(
        makeRequest(auth, "DELETE", "/api/threads/thr_cascade"),
        env,
      );
      expect(deletedThread.status).toBe(200);
      expect(countAudits("thread.delete")).toBe(1);

      // 2. DELETE /api/me/identities/:provider (missing -> 0, valid -> 1, last -> 0)
      const missingId = await worker.fetch(
        makeRequest(auth, "DELETE", "/api/me/identities/gitlab"),
        env,
      );
      expect(missingId.status).toBe(404);
      expect(countAudits("identity.unlink")).toBe(0);

      const okId = await worker.fetch(
        makeRequest(auth, "DELETE", "/api/me/identities/discord"),
        env,
      );
      expect(okId.status).toBe(200);
      expect(countAudits("identity.unlink")).toBe(1);

      const lastId = await worker.fetch(
        makeRequest(auth, "DELETE", "/api/me/identities/github"),
        env,
      );
      expect(lastId.status).toBe(400);
      expect(countAudits("identity.unlink")).toBe(1);

      // 3. DELETE /api/admin/admins/:provider/:providerUserId (missing -> 0, valid -> 1, last -> 0)
      const missingAdmin = await worker.fetch(
        makeRequest(auth, "DELETE", "/api/admin/admins/github/ghost"),
        env,
      );
      expect(missingAdmin.status).toBe(404);
      expect(countAudits("admin.remove")).toBe(0);

      const okAdmin = await worker.fetch(
        makeRequest(auth, "DELETE", "/api/admin/admins/github/gh_c2"),
        env,
      );
      expect(okAdmin.status).toBe(200);
      expect(countAudits("admin.remove")).toBe(1);

      const lastAdmin = await worker.fetch(
        makeRequest(auth, "DELETE", "/api/admin/admins/github/gh_c1"),
        env,
      );
      expect(lastAdmin.status).toBe(400);
      expect(countAudits("admin.remove")).toBe(1);

      // 4. DELETE /api/admin/observability/destinations/:id (missing -> 0, without secret -> 1, with secret -> 2)
      const missingDest = await worker.fetch(
        makeRequest(auth, "DELETE", "/api/admin/observability/destinations/otlp_missing"),
        env,
      );
      expect(missingDest.status).toBe(404);
      expect(countAudits("otlp.delete")).toBe(0);

      const createNoSecret = await worker.fetch(
        makeRequest(auth, "POST", "/api/admin/observability/destinations", {
          name: "No Secret OTLP",
          endpointUrl: "https://otlp.example.com/v1/traces",
        }),
        env,
      );
      const noSecretId = ((await createNoSecret.json()) as ApiEnvelope<{ id: string }>).data?.id ?? "";
      const delNoSecret = await worker.fetch(
        makeRequest(auth, "DELETE", `/api/admin/observability/destinations/${noSecretId}`),
        env,
      );
      expect(delNoSecret.status).toBe(200);
      expect(countAudits("otlp.delete")).toBe(1);

      const createWithSecret = await worker.fetch(
        makeRequest(auth, "POST", "/api/admin/observability/destinations", {
          name: "With Secret OTLP",
          endpointUrl: "https://otlp.example.com/v1/traces",
          authorization: "Bearer otlp-secret-5555",
        }),
        env,
      );
      const withSecretId = ((await createWithSecret.json()) as ApiEnvelope<{ id: string }>).data?.id ?? "";
      const delWithSecret = await worker.fetch(
        makeRequest(auth, "DELETE", `/api/admin/observability/destinations/${withSecretId}`),
        env,
      );
      expect(delWithSecret.status).toBe(200);
      expect(countAudits("otlp.delete")).toBe(2);
      const remainingSecret = harness.sqlite
        .prepare(`SELECT COUNT(*) AS cnt FROM encrypted_secrets WHERE key = ?`)
        .get(`otlp.${withSecretId}.authorization`) as { cnt: number };
      expect(remainingSecret.cnt).toBe(0);

      // 5. DELETE /api/admin/secrets/:key (missing -> 0, existing -> 1)
      const missingSecret = await worker.fetch(
        makeRequest(auth, "DELETE", "/api/admin/secrets/DOES_NOT_EXIST"),
        env,
      );
      expect(missingSecret.status).toBe(404);
      expect(countAudits("secret.delete")).toBe(0);

      await worker.fetch(
        makeRequest(auth, "PUT", "/api/admin/secrets/TEMP_SECRET", { value: "secret-abc-1234" }),
        env,
      );
      const okSecret = await worker.fetch(
        makeRequest(auth, "DELETE", "/api/admin/secrets/TEMP_SECRET"),
        env,
      );
      expect(okSecret.status).toBe(200);
      expect(countAudits("secret.delete")).toBe(1);
    } finally {
      harness.close();
    }
  });

  it("rolls back both primary write and audit log atomically on mid-batch failure", async () => {
    const harness = createSqliteD1Harness();
    try {
      const auth = await seedUser(harness, {
        userId: "usr_d12_atomic",
        identities: [{ provider: "github", providerUserId: "gh_atomic" }],
        admins: [{ provider: "github", providerUserId: "gh_atomic" }],
      });

      // Force the second statement in the batch (INSERT INTO audit_logs) to fail.
      harness.sqlite.exec(`
        CREATE TRIGGER fail_audit_insert
        BEFORE INSERT ON audit_logs
        BEGIN
          SELECT RAISE(ABORT, 'simulated mid-batch audit failure');
        END;
      `);

      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        ENVIRONMENT: "production",
      };

      const res = await worker.fetch(
        makeRequest(auth, "PATCH", "/api/admin/settings/test.rollback_key", {
          value: "should-not-commit",
        }),
        env,
      );
      expect(res.status).toBe(500);

      const settingRow = harness.sqlite
        .prepare(`SELECT key FROM app_settings WHERE key = 'test.rollback_key'`)
        .get();
      expect(settingRow).toBeUndefined();

      const auditCount = harness.sqlite
        .prepare(`SELECT COUNT(*) AS cnt FROM audit_logs`)
        .get() as { cnt: number };
      expect(auditCount.cnt).toBe(0);
    } finally {
      harness.close();
    }
  });
});

describe("D13: collapse 4 workspace routes to 1 post-session D1 round-trip", () => {
  it("PATCH /api/threads/:id/export-git/head uses 1 post-session round-trip on happy path and preserves 404 distinctions", async () => {
    const harness = createSqliteD1Harness();
    try {
      const counting = wrapCountingD1(harness.db);
      const auth = await seedUser(harness, {
        userId: "usr_d13_export",
        identities: [{ provider: "github", providerUserId: "gh_exp" }],
      });
      const now = Date.now();
      const headSha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
      const contentHash = "hash_valid_001";

      harness.sqlite
        .prepare(
          `INSERT INTO threads (id, user_id, title, title_source, mode, last_activity_at, expires_at, created_at)
           VALUES ('thr_active', ?, 'Active Export', 'manual', 'guided_chat', ?, ?, ?)`,
        )
        .run(auth.userId, now, now + 86_400_000, now);
      harness.sqlite
        .prepare(
          `INSERT INTO threads (id, user_id, title, title_source, mode, last_activity_at, expires_at, created_at)
           VALUES ('thr_expired', ?, 'Expired Export', 'manual', 'guided_chat', ?, ?, ?)`,
        )
        .run(auth.userId, now - 10_000, now - 1_000, now - 20_000);
      harness.sqlite
        .prepare(
          `INSERT INTO exported_repos (repo_name, user_id, thread_id, branch, content_sha256, status, created_at, expires_at)
           VALUES ('repo_ok', ?, 'thr_active', 'main', ?, 'pending_push', ?, ?)`,
        )
        .run(auth.userId, contentHash, now, now + 86_400_000);

      const env: AppEnv = {
        DB: counting.db,
        APP_ORIGIN: ORIGIN,
        ENVIRONMENT: "production",
      };

      // Happy path: exactly 1 post-session D1 round-trip (1 batch, 0 standalone).
      counting.reset();
      const okRes = await worker.fetch(
        makeRequest(auth, "PATCH", "/api/threads/thr_active/export-git/head", {
          repoName: "repo_ok",
          headSha,
          contentSha256: contentHash,
        }),
        env,
      );
      expect(okRes.status).toBe(200);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.counts.postSessionStandaloneReads).toBe(0);
      expect(counting.counts.postSessionStandaloneWrites).toBe(0);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);
      const okBody = (await okRes.json()) as ApiEnvelope<{
        repoName: string;
        headSha: string;
        status: string;
      }>;
      expect(okBody.data).toEqual({ repoName: "repo_ok", headSha, status: "active" });

      // Replay of already-activated export -> 404 EXPORT_NOT_FOUND.
      const replayRes = await worker.fetch(
        makeRequest(auth, "PATCH", "/api/threads/thr_active/export-git/head", {
          repoName: "repo_ok",
          headSha,
          contentSha256: contentHash,
        }),
        env,
      );
      expect(replayRes.status).toBe(404);
      const replayBody = (await replayRes.json()) as ApiEnvelope<null>;
      expect(replayBody.responseCode).toBe("EXPORT_NOT_FOUND");

      // Expired thread -> 404 THREAD_NOT_FOUND.
      const expiredRes = await worker.fetch(
        makeRequest(auth, "PATCH", "/api/threads/thr_expired/export-git/head", {
          repoName: "repo_any",
          headSha,
          contentSha256: contentHash,
        }),
        env,
      );
      expect(expiredRes.status).toBe(404);
      const expiredBody = (await expiredRes.json()) as ApiEnvelope<null>;
      expect(expiredBody.responseCode).toBe("THREAD_NOT_FOUND");

      // Missing thread -> 404 THREAD_NOT_FOUND.
      const missingRes = await worker.fetch(
        makeRequest(auth, "PATCH", "/api/threads/thr_missing/export-git/head", {
          repoName: "repo_any",
          headSha,
          contentSha256: contentHash,
        }),
        env,
      );
      expect(missingRes.status).toBe(404);
      const missingBody = (await missingRes.json()) as ApiEnvelope<null>;
      expect(missingBody.responseCode).toBe("THREAD_NOT_FOUND");
    } finally {
      harness.close();
    }
  });

  it("GET /api/threads/:id/transcript/search uses 1 post-session round-trip and enforces ownership/expiry", async () => {
    const harness = createSqliteD1Harness();
    try {
      harness.sqlite.exec(FTS5_MIGRATION_SQL);
      const counting = wrapCountingD1(harness.db);
      const owner = await seedUser(harness, {
        userId: "usr_d13_owner",
        identities: [{ provider: "github", providerUserId: "gh_own" }],
      });
      const other = await seedUser(harness, {
        userId: "usr_d13_other",
        identities: [{ provider: "github", providerUserId: "gh_oth" }],
      });
      const now = Date.now();
      harness.sqlite
        .prepare(
          `INSERT INTO threads (id, user_id, title, title_source, mode, last_activity_at, expires_at, created_at)
           VALUES ('thr_fts_ok', ?, 'Searchable', 'manual', 'guided_chat', ?, ?, ?)`,
        )
        .run(owner.userId, now, now + 86_400_000, now);
      harness.sqlite
        .prepare(
          `INSERT INTO threads (id, user_id, title, title_source, mode, last_activity_at, expires_at, created_at)
           VALUES ('thr_fts_exp', ?, 'Expired', 'manual', 'guided_chat', ?, ?, ?)`,
        )
        .run(owner.userId, now - 10_000, now - 1_000, now - 20_000);
      harness.sqlite
        .prepare(
          `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
           VALUES ('msg_fts_1', 'thr_fts_ok', 'user', 'diagnose cloudflare worker timeout error', 10, ?)`,
        )
        .run(now);
      harness.sqlite
        .prepare(
          `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
           VALUES ('msg_fts_exp', 'thr_fts_exp', 'user', 'secret expired timeout message', 10, ?)`,
        )
        .run(now - 10_000);

      const env: AppEnv = {
        DB: counting.db,
        APP_ORIGIN: ORIGIN,
        ENVIRONMENT: "production",
      };

      // Non-empty query on active thread -> 1 batched post-session round-trip.
      counting.reset();
      const hitRes = await worker.fetch(
        makeRequest(owner, "GET", "/api/threads/thr_fts_ok/transcript/search?q=timeout"),
        env,
      );
      expect(hitRes.status).toBe(200);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);
      const hitBody = (await hitRes.json()) as ApiEnvelope<Array<{ messageId: string }>>;
      expect(hitBody.data).toHaveLength(1);
      expect(hitBody.data?.[0]?.messageId).toBe("msg_fts_1");

      // Blank/punctuation-only query on active thread -> 1 standalone post-session round-trip, returns [].
      counting.reset();
      const blankRes = await worker.fetch(
        makeRequest(owner, "GET", "/api/threads/thr_fts_ok/transcript/search?q=!!!"),
        env,
      );
      expect(blankRes.status).toBe(200);
      expect(counting.counts.postSessionBatches).toBe(0);
      expect(counting.counts.postSessionStandaloneReads).toBe(1);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);
      const blankBody = (await blankRes.json()) as ApiEnvelope<unknown[]>;
      expect(blankBody.data).toEqual([]);

      // Foreign user -> 404 THREAD_NOT_FOUND with data: null (FTS rows discarded).
      counting.reset();
      const foreignRes = await worker.fetch(
        makeRequest(other, "GET", "/api/threads/thr_fts_ok/transcript/search?q=timeout"),
        env,
      );
      expect(foreignRes.status).toBe(404);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);
      const foreignBody = (await foreignRes.json()) as ApiEnvelope<null>;
      expect(foreignBody.responseCode).toBe("THREAD_NOT_FOUND");
      expect(foreignBody.data).toBeNull();

      // Expired thread -> 404 THREAD_NOT_FOUND with data: null.
      counting.reset();
      const expiredRes = await worker.fetch(
        makeRequest(owner, "GET", "/api/threads/thr_fts_exp/transcript/search?q=timeout"),
        env,
      );
      expect(expiredRes.status).toBe(404);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);
      const expiredBody = (await expiredRes.json()) as ApiEnvelope<null>;
      expect(expiredBody.responseCode).toBe("THREAD_NOT_FOUND");
      expect(expiredBody.data).toBeNull();
    } finally {
      harness.close();
    }
  });

  it("GET /api/me/audit-logs uses 1 post-session round-trip for enabled, missing, malformed, and disabled states", async () => {
    const harness = createSqliteD1Harness();
    try {
      const counting = wrapCountingD1(harness.db);
      const auth = await seedUser(harness, {
        userId: "usr_d13_audit",
        identities: [{ provider: "github", providerUserId: "gh_aud" }],
      });
      const now = Date.now();
      harness.sqlite
        .prepare(
          `INSERT INTO audit_logs (
             id, scope, actor_user_id, actor_role, actor_display,
             action, resource_type, resource_id, summary, diff_json, request_id, created_at
           ) VALUES ('aud_u1', 'user', ?, 'user', 'User', 'preferences.update', 'user_preferences', ?, 'Updated', NULL, 'req_1', ?)`,
        )
        .run(auth.userId, auth.userId, now);

      const env: AppEnv = {
        DB: counting.db,
        APP_ORIGIN: ORIGIN,
        ENVIRONMENT: "production",
      };

      // Missing setting -> treated as enabled, 1 batch round-trip.
      counting.reset();
      const missingRes = await worker.fetch(makeRequest(auth, "GET", "/api/me/audit-logs"), env);
      expect(missingRes.status).toBe(200);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);
      const missingBody = (await missingRes.json()) as ApiEnvelope<Array<{ id: string }>>;
      expect(missingBody.data).toHaveLength(1);
      expect(missingBody.data?.[0]?.id).toBe("aud_u1");

      // Malformed JSON -> treated as enabled, 1 batch round-trip.
      harness.sqlite
        .prepare(
          `INSERT INTO app_settings (key, value_json, updated_by, updated_at)
           VALUES ('audit.user_log_enabled', '{not-json', ?, ?)`,
        )
        .run(auth.userId, now);
      counting.reset();
      const malformedRes = await worker.fetch(makeRequest(auth, "GET", "/api/me/audit-logs"), env);
      expect(malformedRes.status).toBe(200);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);

      // Explicitly disabled (false) -> 403 FEATURE_DISABLED with data: null, 1 batch round-trip.
      harness.sqlite
        .prepare(`UPDATE app_settings SET value_json = 'false' WHERE key = 'audit.user_log_enabled'`)
        .run();
      counting.reset();
      const disabledRes = await worker.fetch(makeRequest(auth, "GET", "/api/me/audit-logs"), env);
      expect(disabledRes.status).toBe(403);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);
      const disabledBody = (await disabledRes.json()) as ApiEnvelope<null>;
      expect(disabledBody.responseCode).toBe("FEATURE_DISABLED");
      expect(disabledBody.data).toBeNull();
    } finally {
      harness.close();
    }
  });

  it("PATCH /api/threads/:id uses 1 post-session round-trip via RETURNING title for heartbeats, renames, and expired threads", async () => {
    const harness = createSqliteD1Harness();
    try {
      const counting = wrapCountingD1(harness.db);
      const auth = await seedUser(harness, {
        userId: "usr_d13_patch",
        identities: [{ provider: "github", providerUserId: "gh_patch" }],
      });
      const now = Date.now();
      harness.sqlite
        .prepare(
          `INSERT INTO threads (id, user_id, title, title_source, mode, last_activity_at, expires_at, created_at)
           VALUES ('thr_hb', ?, 'Existing Thread Title', 'auto', 'guided_chat', ?, ?, ?)`,
        )
        .run(auth.userId, now, now + 86_400_000, now);
      harness.sqlite
        .prepare(
          `INSERT INTO threads (id, user_id, title, title_source, mode, last_activity_at, expires_at, created_at)
           VALUES ('thr_hb_exp', ?, 'Expired Thread', 'manual', 'guided_chat', ?, ?, ?)`,
        )
        .run(auth.userId, now - 10_000, now - 1_000, now - 20_000);

      const env: AppEnv = {
        DB: counting.db,
        APP_ORIGIN: ORIGIN,
        ENVIRONMENT: "production",
      };

      // Blank-title heartbeat -> 1 post-session round-trip, preserves existing title.
      counting.reset();
      const hbRes = await worker.fetch(
        makeRequest(auth, "PATCH", "/api/threads/thr_hb", {}),
        env,
      );
      expect(hbRes.status).toBe(200);
      expect(counting.counts.postSessionStandaloneWrites).toBe(1);
      expect(counting.counts.postSessionStandaloneReads).toBe(0);
      expect(counting.counts.postSessionBatches).toBe(0);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);
      const hbBody = (await hbRes.json()) as ApiEnvelope<{ id: string; updated: boolean; title: string }>;
      expect(hbBody.data).toEqual({
        id: "thr_hb",
        updated: true,
        title: "Existing Thread Title",
      });

      // Explicit manual rename -> 1 post-session round-trip, returns sanitized manual title.
      counting.reset();
      const renameRes = await worker.fetch(
        makeRequest(auth, "PATCH", "/api/threads/thr_hb", { title: "  Renamed Thread  " }),
        env,
      );
      expect(renameRes.status).toBe(200);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);
      const renameBody = (await renameRes.json()) as ApiEnvelope<{ id: string; updated: boolean; title: string }>;
      expect(renameBody.data).toEqual({
        id: "thr_hb",
        updated: true,
        title: "Renamed Thread",
      });

      // Expired thread -> 1 post-session round-trip, 404 THREAD_NOT_FOUND, does not resurrect.
      counting.reset();
      const expRes = await worker.fetch(
        makeRequest(auth, "PATCH", "/api/threads/thr_hb_exp", { title: "Resurrect Attempt" }),
        env,
      );
      expect(expRes.status).toBe(404);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);
      const expBody = (await expRes.json()) as ApiEnvelope<null>;
      expect(expBody.responseCode).toBe("THREAD_NOT_FOUND");
      const stillExpired = harness.sqlite
        .prepare(`SELECT title, expires_at FROM threads WHERE id = 'thr_hb_exp'`)
        .get() as { title: string; expires_at: number };
      expect(stillExpired.title).toBe("Expired Thread");
      expect(stillExpired.expires_at).toBeLessThan(now);
    } finally {
      harness.close();
    }
  });
});

describe("batched admin D1 reads", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("GET /api/admin/prompts/:slug uses 1 post-session read round-trip, returns 404 PROMPT_NOT_FOUND, and handles empty versions", async () => {
    const harness = createSqliteD1Harness();
    try {
      const counting = wrapCountingD1(harness.db);
      const auth = await seedUser(harness, {
        userId: "usr_admin_prompt_detail",
        identities: [{ provider: "github", providerUserId: "gh_pd" }],
        admins: [{ provider: "github", providerUserId: "gh_pd" }],
      });
      const now = Date.now();
      harness.sqlite
        .prepare(
          `INSERT INTO prompts (slug, title, description, active_version_id, allowed_vars_json, updated_by, updated_at)
           VALUES ('system.with_versions', 'With Versions', 'Prompt desc', 'pv_1', '["topic"]', ?, ?),
                  ('system.empty_versions', 'Empty Versions', NULL, NULL, '[]', ?, ?)`,
        )
        .run(auth.userId, now, auth.userId, now);
      harness.sqlite
        .prepare(
          `INSERT INTO prompt_versions (id, prompt_slug, version_number, content_md, content_sha256, change_summary, status, created_by, created_at)
           VALUES ('pv_1', 'system.with_versions', 1, 'Prompt v1', 'sha1', 'Initial', 'published', ?, ?)`,
        )
        .run(auth.userId, now);

      const env: AppEnv = {
        DB: counting.db,
        APP_ORIGIN: ORIGIN,
        ENVIRONMENT: "production",
      };

      // Prompt with versions -> 1 post-session batched read round-trip.
      counting.reset();
      const okRes = await worker.fetch(
        makeRequest(auth, "GET", "/api/admin/prompts/system.with_versions"),
        env,
      );
      expect(okRes.status).toBe(200);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.counts.postSessionStandaloneReads).toBe(0);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);
      const okBody = (await okRes.json()) as ApiEnvelope<{
        prompt: { slug: string; title: string };
        versions: Array<{ id: string; version_number: number }>;
      }>;
      expect(okBody.data?.prompt.slug).toBe("system.with_versions");
      expect(okBody.data?.versions).toHaveLength(1);
      expect(okBody.data?.versions[0]?.id).toBe("pv_1");

      // Prompt with zero versions -> 1 post-session batched read round-trip and empty versions array.
      counting.reset();
      const emptyRes = await worker.fetch(
        makeRequest(auth, "GET", "/api/admin/prompts/system.empty_versions"),
        env,
      );
      expect(emptyRes.status).toBe(200);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.counts.postSessionStandaloneReads).toBe(0);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);
      const emptyBody = (await emptyRes.json()) as ApiEnvelope<{
        prompt: { slug: string; description: string | null };
        versions: unknown[];
      }>;
      expect(emptyBody.data?.prompt.slug).toBe("system.empty_versions");
      expect(emptyBody.data?.prompt.description).toBeNull();
      expect(emptyBody.data?.versions).toEqual([]);

      // Missing prompt -> 1 post-session batched read round-trip and 404 PROMPT_NOT_FOUND.
      counting.reset();
      const missingRes = await worker.fetch(
        makeRequest(auth, "GET", "/api/admin/prompts/system.does_not_exist"),
        env,
      );
      expect(missingRes.status).toBe(404);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.counts.postSessionStandaloneReads).toBe(0);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);
      const missingBody = (await missingRes.json()) as ApiEnvelope<null>;
      expect(missingBody.responseCode).toBe("PROMPT_NOT_FOUND");
    } finally {
      harness.close();
    }
  });

  it("POST /api/admin/observability/destinations/:id/test always batches destination and secret reads, enforces 404 first, and guards missing encryption key", async () => {
    const harness = createSqliteD1Harness();
    try {
      const counting = wrapCountingD1(harness.db);
      const auth = await seedUser(harness, {
        userId: "usr_admin_otlp_test",
        identities: [{ provider: "github", providerUserId: "gh_otlp" }],
        admins: [{ provider: "github", providerUserId: "gh_otlp" }],
      });
      const now = Date.now();
      const encryptedSecret = await encryptWithAad(
        "Bearer otlp-secret-header",
        TEST_ENCRYPTION_KEY,
        "otlp.otlp_with_auth.authorization",
      );

      harness.sqlite
        .prepare(
          `INSERT INTO otlp_destinations (id, name, enabled, endpoint_url, auth_header_name, headers_json, resource_attrs_json, updated_by, updated_at, created_at)
           VALUES ('otlp_with_auth', 'With Auth', 1, 'https://otlp.example.com/v1/traces', 'Authorization', '{}', '{}', ?, ?, ?),
                  ('otlp_no_auth', 'No Auth', 1, 'https://otlp.example.com/v1/traces', 'Authorization', '{}', '{}', ?, ?, ?)`,
        )
        .run(auth.userId, now, now, auth.userId, now, now);
      harness.sqlite
        .prepare(
          `INSERT INTO encrypted_secrets (key, ciphertext, iv, key_version, last4, updated_by, updated_at)
           VALUES ('otlp.otlp_with_auth.authorization', ?, ?, 'v1', 'ader', ?, ?),
                  ('otlp.otlp_missing.authorization', ?, ?, 'v1', 'ader', ?, ?)`,
        )
        .run(
          encryptedSecret.ciphertext,
          encryptedSecret.iv,
          auth.userId,
          now,
          encryptedSecret.ciphertext,
          encryptedSecret.iv,
          auth.userId,
          now,
        );

      const envWithKey: AppEnv = {
        DB: counting.db,
        APP_ORIGIN: ORIGIN,
        ENVIRONMENT: "production",
        CREDENTIAL_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
      };
      const envWithoutKey: AppEnv = {
        DB: counting.db,
        APP_ORIGIN: ORIGIN,
        ENVIRONMENT: "production",
      };

      // 1. With CREDENTIAL_ENCRYPTION_KEY and stored secret -> 1 post-session batch read, decrypted header sent.
      const fetchWithAuthSpy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (_url, init) => {
          const headers = new Headers(init?.headers);
          expect(headers.get("Authorization")).toBe("Bearer otlp-secret-header");
          return new Response("", { status: 200 });
        });

      counting.reset();
      const okAuthRes = await worker.fetch(
        makeRequest(auth, "POST", "/api/admin/observability/destinations/otlp_with_auth/test"),
        envWithKey,
      );
      expect(okAuthRes.status).toBe(200);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.counts.postSessionStandaloneReads).toBe(0);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);
      expect(fetchWithAuthSpy).toHaveBeenCalledTimes(1);
      const okAuthBody = (await okAuthRes.json()) as ApiEnvelope<{ ok: boolean; destinationId: string }>;
      expect(okAuthBody.data?.ok).toBe(true);
      vi.restoreAllMocks();

      // 2. Without CREDENTIAL_ENCRYPTION_KEY and stored secret -> 1 post-session batch read, returns missing-key error without calling fetch.
      const fetchBlockedSpy = vi.spyOn(globalThis, "fetch");
      counting.reset();
      const missingKeyRes = await worker.fetch(
        makeRequest(auth, "POST", "/api/admin/observability/destinations/otlp_with_auth/test"),
        envWithoutKey,
      );
      expect(missingKeyRes.status).toBe(200);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.counts.postSessionStandaloneReads).toBe(0);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);
      expect(fetchBlockedSpy).not.toHaveBeenCalled();
      const missingKeyBody = (await missingKeyRes.json()) as ApiEnvelope<{
        ok: boolean;
        error?: string;
      }>;
      expect(missingKeyBody.data?.ok).toBe(false);
      expect(missingKeyBody.data?.error).toContain("CREDENTIAL_ENCRYPTION_KEY is not configured");
      vi.restoreAllMocks();

      // 3. Without CREDENTIAL_ENCRYPTION_KEY and destination without secret -> 1 post-session batch read, delivers span.
      const fetchNoAuthSpy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (_url, init) => {
          const headers = new Headers(init?.headers);
          expect(headers.get("Authorization")).toBeNull();
          return new Response("", { status: 200 });
        });
      counting.reset();
      const okNoAuthRes = await worker.fetch(
        makeRequest(auth, "POST", "/api/admin/observability/destinations/otlp_no_auth/test"),
        envWithoutKey,
      );
      expect(okNoAuthRes.status).toBe(200);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.counts.postSessionStandaloneReads).toBe(0);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);
      expect(fetchNoAuthSpy).toHaveBeenCalledTimes(1);
      vi.restoreAllMocks();

      // 4. Missing destination (even with an orphaned secret and unset encryption key) -> 1 post-session batch read, 404 DESTINATION_NOT_FOUND first.
      counting.reset();
      const missingDestRes = await worker.fetch(
        makeRequest(auth, "POST", "/api/admin/observability/destinations/otlp_missing/test"),
        envWithoutKey,
      );
      expect(missingDestRes.status).toBe(404);
      expect(counting.counts.postSessionBatches).toBe(1);
      expect(counting.counts.postSessionStandaloneReads).toBe(0);
      expect(counting.totalPostSessionRoundTrips()).toBe(1);
      const missingDestBody = (await missingDestRes.json()) as ApiEnvelope<null>;
      expect(missingDestBody.responseCode).toBe("DESTINATION_NOT_FOUND");
    } finally {
      harness.close();
    }
  });
});
