import { afterEach, describe, expect, it, vi } from "vitest";
import { parseApiEnvelope, parseArray, parseFiniteNumber, parseRecord, parseString, isNullableString } from "../../src/shared/runtime-guards.js";
import type { ApiEnvelope } from "../../src/shared/api-envelope.js";
import { sha256Hex } from "../../src/worker/crypto.js";
import worker from "../../src/worker/index.js";
import { createSqliteD1Harness } from "./helpers/sqlite-d1.js";

const TEST_ORIGIN = "https://prismoar.example.com";

interface AuthTestFixture {
  readonly sessionToken: string;
  readonly csrfToken: string;
}

async function seedAuthenticatedUser(
  db: D1Database,
  userId: string,
  identities: readonly { readonly provider: string; readonly providerUserId: string }[],
  admins: readonly { readonly provider: string; readonly providerUserId: string }[] = [],
): Promise<AuthTestFixture> {
  const now = Date.now();
  const sessionToken = `session_token_${userId}_0123456789`;
  const csrfToken = `csrf_token_${userId}_0123456789`;
  const [sessionHash, csrfHash] = await Promise.all([
    sha256Hex(sessionToken),
    sha256Hex(csrfToken),
  ]);

  await db
    .prepare(
      `INSERT INTO users (id, display_name, avatar_url, created_at, updated_at)
       VALUES (?1, ?2, NULL, ?3, ?3)`,
    )
    .bind(userId, `User ${userId}`, now)
    .run();

  for (const ident of identities) {
    await db
      .prepare(
        `INSERT INTO user_identities (provider, provider_user_id, user_id, created_at)
         VALUES (?1, ?2, ?3, ?4)`,
      )
      .bind(ident.provider, ident.providerUserId, userId, now)
      .run();
  }

  for (const admin of admins) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO admin_allowlist (provider, provider_user_id, note, added_by, created_at)
         VALUES (?1, ?2, 'test', 'test', ?3)`,
      )
      .bind(admin.provider, admin.providerUserId, now)
      .run();
  }

  await db
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, csrf_hash, expires_at, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5)`,
    )
    .bind(sessionHash, userId, csrfHash, now + 3_600_000, now)
    .run();

  return { sessionToken, csrfToken };
}

function buildDeleteRequest(path: string, creds: AuthTestFixture): Request {
  return new Request(`${TEST_ORIGIN}${path}`, {
    method: "DELETE",
    headers: {
      Origin: TEST_ORIGIN,
      Cookie: `__Host-session=${creds.sessionToken}; __Host-csrf=${creds.csrfToken}`,
      "X-CSRF-Token": creds.csrfToken,
    },
  });
}

function createAdminMockDb(): D1Database {
  const prepare = (sql: string): D1PreparedStatement => {
    const normalized = sql.replace(/\s+/g, " ").trim();
    const stmt = {
      bind: () => stmt,
      first: async () => {
        if (normalized.includes("FROM sessions s")) {
          return {
            token_hash: "hashed",
            user_id: "usr_admin",
            csrf_hash: "csrf_hashed",
            preview_role: null,
            expires_at: Date.now() + 60_000,
            display_name: "Admin User",
            avatar_url: null,
            is_admin: 1,
          };
        }
        if (normalized.includes("SELECT 1 AS is_admin")) {
          return { is_admin: 1 };
        }
        if (normalized.includes("FROM prompts WHERE slug")) {
          return {
            slug: "system-tutor",
            title: "System Tutor",
            description: "Default tutor prompt",
            active_version_id: "pv_1",
            allowed_vars_json: "[]",
            updated_by: "usr_admin",
            updated_at: 1_700_000_000_000,
          };
        }
        return null;
      },
      all: async () => {
        if (normalized.includes("FROM prompts WHERE slug")) {
          return {
            results: [
              {
                slug: "system-tutor",
                title: "System Tutor",
                description: "Default tutor prompt",
                active_version_id: "pv_1",
                allowed_vars_json: "[]",
                updated_by: "usr_admin",
                updated_at: 1_700_000_000_000,
              },
            ],
            success: true,
            meta: {},
          };
        }
        if (normalized.includes("FROM prompt_versions")) {
          return {
            results: [
              {
                id: "pv_1",
                version_number: 1,
                content_md: "# Tutor",
                content_sha256: "abc123",
                change_summary: "Initial",
                status: "published",
                created_by: "usr_admin",
                created_at: 1_700_000_000_000,
              },
            ],
            success: true,
            meta: {},
          };
        }
        if (normalized.includes("FROM app_settings")) {
          return {
            results: [
              {
                key: "daily_limit_inr",
                value_json: "25",
                description: "Daily hosted credit limit",
                updated_by: "usr_admin",
                updated_at: 1_700_000_000_000,
              },
            ],
            success: true,
            meta: {},
          };
        }
        if (normalized.includes("FROM admin_allowlist")) {
          return {
            results: [
              {
                provider: "discord",
                provider_user_id: "12345",
                note: "bootstrap",
                added_by: "env",
                created_at: 1_700_000_000_000,
              },
            ],
            success: true,
            meta: {},
          };
        }
        return { results: [], success: true, meta: {} };
      },
      run: async () => ({ results: [], success: true, meta: {} }),
      raw: async () => [],
    };
    return stmt as unknown as D1PreparedStatement;
  };
  return {
    prepare,
    batch: async (stmts: readonly D1PreparedStatement[]) =>
      Promise.all(stmts.map((s) => s.all())),
    exec: async () => ({ count: 0, duration: 0 }),
    withSession: () => {
      throw new Error("not implemented");
    },
    dump: async () => new ArrayBuffer(0),
  } as unknown as D1Database;
}

function createAdminSessionDb(sessionTokenHash: string, csrfHash: string): D1Database {
  const futureExpiry = Date.now() + 60_000;
  const mockDb = {
    prepare(query: string) {
      return {
        bind(..._values: unknown[]) {
          return {
            async first<T>(): Promise<T | null> {
              if (query.includes("FROM sessions")) {
                return {
                  token_hash: sessionTokenHash,
                  user_id: "usr_admin",
                  csrf_hash: csrfHash,
                  preview_role: null,
                  expires_at: futureExpiry,
                  display_name: "Admin",
                  avatar_url: null,
                  is_admin: 1,
                } as T;
              }
              if (query.includes("admin_allowlist")) {
                return { is_admin: 1 } as T;
              }
              return null;
            },
            async all<T>(): Promise<{ results: T[] }> {
              return { results: [] };
            },
            async run(): Promise<{ success: boolean }> {
              return { success: true };
            },
          };
        },
      };
    },
    async batch<T = unknown>(statements: readonly D1PreparedStatement[]): Promise<D1Result<T>[]> {
      return statements.map(
        () =>
          ({
            success: true,
            results: [],
            meta: {
              duration: 0,
              size_after: 0,
              rows_read: 0,
              rows_written: 1,
              last_row_id: 0,
              changed_db: true,
              changes: 1,
            },
          }) as unknown as D1Result<T>,
      );
    },
  };
  return mockDb as unknown as D1Database;
}

describe("workspace & admin route protection", () => {
  it("rejects unauthenticated requests to workspace and admin endpoints", async () => {
    const paths: Array<{ method: string; path: string }> = [
      { method: "GET", path: "/api/threads" },
      { method: "POST", path: "/api/threads" },
      { method: "GET", path: "/api/me/credits" },
      { method: "GET", path: "/api/me/preferences" },
      { method: "GET", path: "/api/me/identities" },
      { method: "GET", path: "/api/me/audit-logs" },
      { method: "GET", path: "/api/admin/prompts" },
      { method: "GET", path: "/api/admin/settings" },
      { method: "GET", path: "/api/admin/secrets" },
      { method: "GET", path: "/api/admin/observability/destinations" },
      { method: "GET", path: "/api/admin/audit-logs" },
      { method: "GET", path: "/api/admin/admins" },
    ];

    for (const item of paths) {
      const res = await worker.fetch(
        new Request(`https://prismoar.example.com${item.path}`, {
          method: item.method,
        }),
      );
      expect(res.status, `${item.method} ${item.path}`).toBe(401);
      const body = parseApiEnvelope(await res.json(), parseRecord);
      expect(body).not.toBeNull();
      expect(body?.success).toBe(false);
      expect(body?.responseCode).toBe("UNAUTHENTICATED");
    }
  });

  it("returns typed D1 rows for admin prompt versions, settings, and admin allowlist", async () => {
    const env = {
      DB: createAdminMockDb(),
      APP_ORIGIN: "https://prismoar.example.com",
    };
    const headers = {
      Cookie: "__Host-session=123456789012345678901234567890",
    };

    const promptRes = await worker.fetch(
      new Request("https://prismoar.example.com/api/admin/prompts/system-tutor", { headers }),
      env,
    );
    expect(promptRes.status).toBe(200);
    const promptEnv = parseApiEnvelope(await promptRes.json(), (val) => {
      const rec = parseRecord(val);
      if (rec === null) return null;
      const prompt = parseRecord(rec["prompt"]);
      const versions = parseArray((item) => {
        const vRec = parseRecord(item);
        if (vRec === null) return null;
        const id = parseString(vRec["id"]);
        const versionNumber = parseFiniteNumber(vRec["version_number"]);
        const contentMd = parseString(vRec["content_md"]);
        if (id === null || versionNumber === null || contentMd === null) return null;
        return { id, version_number: versionNumber, content_md: contentMd };
      })(rec["versions"]);
      if (prompt === null || versions === null) return null;
      return { prompt, versions };
    });
    expect(promptEnv?.success).toBe(true);
    expect(promptEnv?.data?.versions).toHaveLength(1);
    expect(promptEnv?.data?.versions[0]?.id).toBe("pv_1");

    const settingsRes = await worker.fetch(
      new Request("https://prismoar.example.com/api/admin/settings", { headers }),
      env,
    );
    expect(settingsRes.status).toBe(200);
    const settingsEnv = parseApiEnvelope(
      await settingsRes.json(),
      parseArray((item) => {
        const rec = parseRecord(item);
        if (rec === null) return null;
        const key = parseString(rec["key"]);
        const valueJson = parseString(rec["value_json"]);
        const description = rec["description"];
        if (key === null || valueJson === null || !isNullableString(description)) return null;
        return { key, value_json: valueJson, description };
      }),
    );
    expect(settingsEnv?.success).toBe(true);
    expect(settingsEnv?.data?.[0]?.key).toBe("daily_limit_inr");

    const adminsRes = await worker.fetch(
      new Request("https://prismoar.example.com/api/admin/admins", { headers }),
      env,
    );
    expect(adminsRes.status).toBe(200);
    const adminsEnv = parseApiEnvelope(
      await adminsRes.json(),
      parseArray((item) => {
        const rec = parseRecord(item);
        if (rec === null) return null;
        const provider = parseString(rec["provider"]);
        const providerUserId = parseString(rec["provider_user_id"]);
        const note = rec["note"];
        if (provider === null || providerUserId === null || !isNullableString(note)) return null;
        return { provider, provider_user_id: providerUserId, note };
      }),
    );
    expect(adminsEnv?.success).toBe(true);
    expect(adminsEnv?.data?.[0]?.provider).toBe("discord");
    expect(adminsEnv?.data?.[0]?.provider_user_id).toBe("12345");
  });

  it("rejects reserved authHeaderName values on POST /api/admin/observability/destinations", async () => {
    const rawSession = "session_token_admin_test";
    const rawCsrf = "csrf_token_admin_test";
    const [sessionHash, csrfHash] = await Promise.all([
      sha256Hex(rawSession),
      sha256Hex(rawCsrf),
    ]);
    const db = createAdminSessionDb(sessionHash, csrfHash);

    const reservedHeaders = [
      "User-Agent",
      "user-agent",
      "USER-AGENT",
      "Content-Type",
      "content-type",
      "Host",
      " host ",
    ];

    for (const authHeaderName of reservedHeaders) {
      const req = new Request(
        "https://prismoar.example.com/api/admin/observability/destinations",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://prismoar.example.com",
            Cookie: `__Host-session=${rawSession}; __Host-csrf=${rawCsrf}`,
            "X-CSRF-Token": rawCsrf,
          },
          body: JSON.stringify({
            name: "OTLP Test",
            endpointUrl: "https://otlp.example.com/v1/traces",
            authHeaderName,
          }),
        },
      );

      const res = await worker.fetch(req, {
        DB: db,
        APP_ORIGIN: "https://prismoar.example.com",
        ENVIRONMENT: "production",
      });

      expect(res.status, `authHeaderName=${authHeaderName}`).toBe(400);
      const body = (await res.json()) as ApiEnvelope<null>;
      expect(body.success).toBe(false);
      expect(body.responseCode).toBe("INVALID_DESTINATION");
    }
  });

  it("returns 503 ENCRYPTION_UNAVAILABLE when authorization is set without CREDENTIAL_ENCRYPTION_KEY and 201 hasAuth: false without authorization", async () => {
    const rawSession = "session_token_admin_otlp_enc";
    const rawCsrf = "csrf_token_admin_otlp_enc";
    const [sessionHash, csrfHash] = await Promise.all([
      sha256Hex(rawSession),
      sha256Hex(rawCsrf),
    ]);
    const db = createAdminSessionDb(sessionHash, csrfHash);

    const makeReq = (payload: Record<string, unknown>) =>
      new Request("https://prismoar.example.com/api/admin/observability/destinations", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://prismoar.example.com",
          Cookie: `__Host-session=${rawSession}; __Host-csrf=${rawCsrf}`,
          "X-CSRF-Token": rawCsrf,
        },
        body: JSON.stringify(payload),
      });

    // Missing encryption key with authorization -> 503 ENCRYPTION_UNAVAILABLE.
    const resMissing = await worker.fetch(
      makeReq({
        name: "Auth OTLP",
        endpointUrl: "https://otlp.example.com/v1/traces",
        authorization: "Bearer secret-token-1234",
      }),
      {
        DB: db,
        APP_ORIGIN: "https://prismoar.example.com",
        ENVIRONMENT: "production",
      },
    );
    expect(resMissing.status).toBe(503);
    const missingBody = (await resMissing.json()) as ApiEnvelope<null>;
    expect(missingBody.responseCode).toBe("ENCRYPTION_UNAVAILABLE");

    // Empty-string encryption key with authorization -> 503 ENCRYPTION_UNAVAILABLE.
    const resEmpty = await worker.fetch(
      makeReq({
        name: "Auth OTLP Empty Key",
        endpointUrl: "https://otlp.example.com/v1/traces",
        authorization: "Bearer secret-token-1234",
      }),
      {
        DB: db,
        APP_ORIGIN: "https://prismoar.example.com",
        ENVIRONMENT: "production",
        CREDENTIAL_ENCRYPTION_KEY: "",
      },
    );
    expect(resEmpty.status).toBe(503);
    const emptyBody = (await resEmpty.json()) as ApiEnvelope<null>;
    expect(emptyBody.responseCode).toBe("ENCRYPTION_UNAVAILABLE");

    // Unauthenticated destination without encryption key -> 201 with hasAuth: false.
    const resNoAuth = await worker.fetch(
      makeReq({
        name: "Public OTLP",
        endpointUrl: "https://otlp.example.com/v1/traces",
      }),
      {
        DB: db,
        APP_ORIGIN: "https://prismoar.example.com",
        ENVIRONMENT: "production",
      },
    );
    expect(resNoAuth.status).toBe(201);
    const noAuthBody = (await resNoAuth.json()) as ApiEnvelope<{ hasAuth: boolean }>;
    expect(noAuthBody.data?.hasAuth).toBe(false);
  });
});

describe("atomic last-admin and last-identity delete guards", () => {
  it("prevents concurrent DELETE /api/admin/admins requests from removing the last admin", async () => {
    const harness = createSqliteD1Harness({ statementDelayMs: 15 });
    try {
      const creds = await seedAuthenticatedUser(
        harness.db,
        "usr_admin_race",
        [{ provider: "github", providerUserId: "admin1" }],
        [
          { provider: "github", providerUserId: "admin1" },
          { provider: "github", providerUserId: "admin2" },
        ],
      );
      const env = {
        DB: harness.db,
        APP_ORIGIN: TEST_ORIGIN,
        ENVIRONMENT: "production",
      };

      const [res1, res2] = await Promise.all([
        worker.fetch(buildDeleteRequest("/api/admin/admins/github/admin1", creds), env),
        worker.fetch(buildDeleteRequest("/api/admin/admins/github/admin2", creds), env),
      ]);

      const statuses = [res1.status, res2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 400]);

      const failedRes = res1.status === 400 ? res1 : res2;
      const failedBody = (await failedRes.json()) as ApiEnvelope<null>;
      expect(failedBody.responseCode).toBe("CANNOT_REMOVE_LAST_ADMIN");

      const remaining = harness.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM admin_allowlist")
        .get() as { cnt: number };
      expect(remaining.cnt).toBe(1);

      const auditRows = harness.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'admin.remove'")
        .get() as { cnt: number };
      expect(auditRows.cnt).toBe(1);
    } finally {
      harness.close();
    }
  });

  it("returns 404 ADMIN_NOT_FOUND without audit log when deleting a nonexistent admin", async () => {
    const harness = createSqliteD1Harness();
    try {
      const creds = await seedAuthenticatedUser(
        harness.db,
        "usr_admin_missing",
        [{ provider: "github", providerUserId: "admin1" }],
        [
          { provider: "github", providerUserId: "admin1" },
          { provider: "github", providerUserId: "admin2" },
        ],
      );
      const env = {
        DB: harness.db,
        APP_ORIGIN: TEST_ORIGIN,
        ENVIRONMENT: "production",
      };

      const res = await worker.fetch(
        buildDeleteRequest("/api/admin/admins/github/nonexistent", creds),
        env,
      );
      expect(res.status).toBe(404);
      const body = (await res.json()) as ApiEnvelope<null>;
      expect(body.responseCode).toBe("ADMIN_NOT_FOUND");

      const auditRows = harness.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'admin.remove'")
        .get() as { cnt: number };
      expect(auditRows.cnt).toBe(0);
    } finally {
      harness.close();
    }
  });

  it("returns 404 ADMIN_NOT_FOUND when deleting a nonexistent admin even if only 1 admin exists", async () => {
    const harness = createSqliteD1Harness();
    try {
      const creds = await seedAuthenticatedUser(
        harness.db,
        "usr_admin_single_missing",
        [{ provider: "github", providerUserId: "only_admin" }],
        [{ provider: "github", providerUserId: "only_admin" }],
      );
      const env = {
        DB: harness.db,
        APP_ORIGIN: TEST_ORIGIN,
        ENVIRONMENT: "production",
      };

      const res = await worker.fetch(
        buildDeleteRequest("/api/admin/admins/github/nonexistent", creds),
        env,
      );
      expect(res.status).toBe(404);
      const body = (await res.json()) as ApiEnvelope<null>;
      expect(body.responseCode).toBe("ADMIN_NOT_FOUND");

      const remaining = harness.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM admin_allowlist")
        .get() as { cnt: number };
      expect(remaining.cnt).toBe(1);

      const auditRows = harness.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'admin.remove'")
        .get() as { cnt: number };
      expect(auditRows.cnt).toBe(0);
    } finally {
      harness.close();
    }
  });

  it("prevents concurrent DELETE /api/me/identities requests from unlinking the last identity", async () => {
    const harness = createSqliteD1Harness({ statementDelayMs: 15 });
    try {
      const creds = await seedAuthenticatedUser(harness.db, "usr_ident_race", [
        { provider: "github", providerUserId: "gh_1" },
        { provider: "discord", providerUserId: "dc_1" },
      ]);
      const env = {
        DB: harness.db,
        APP_ORIGIN: TEST_ORIGIN,
        ENVIRONMENT: "production",
      };

      const [res1, res2] = await Promise.all([
        worker.fetch(buildDeleteRequest("/api/me/identities/github", creds), env),
        worker.fetch(buildDeleteRequest("/api/me/identities/discord", creds), env),
      ]);

      const statuses = [res1.status, res2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 400]);

      const failedRes = res1.status === 400 ? res1 : res2;
      const failedBody = (await failedRes.json()) as ApiEnvelope<null>;
      expect(failedBody.responseCode).toBe("CANNOT_UNLINK_LAST_IDENTITY");

      const remaining = harness.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM user_identities WHERE user_id = 'usr_ident_race'")
        .get() as { cnt: number };
      expect(remaining.cnt).toBe(1);

      const auditRows = harness.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'identity.unlink'")
        .get() as { cnt: number };
      expect(auditRows.cnt).toBe(1);
    } finally {
      harness.close();
    }
  });

  it("returns 404 IDENTITY_NOT_FOUND without audit log when unlinking a provider not linked", async () => {
    const harness = createSqliteD1Harness();
    try {
      const creds = await seedAuthenticatedUser(harness.db, "usr_ident_missing", [
        { provider: "github", providerUserId: "gh_1" },
        { provider: "discord", providerUserId: "dc_1" },
      ]);
      const env = {
        DB: harness.db,
        APP_ORIGIN: TEST_ORIGIN,
        ENVIRONMENT: "production",
      };

      const res = await worker.fetch(
        buildDeleteRequest("/api/me/identities/google", creds),
        env,
      );
      expect(res.status).toBe(404);
      const body = (await res.json()) as ApiEnvelope<null>;
      expect(body.responseCode).toBe("IDENTITY_NOT_FOUND");

      const auditRows = harness.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'identity.unlink'")
        .get() as { cnt: number };
      expect(auditRows.cnt).toBe(0);
    } finally {
      harness.close();
    }
  });

  it("returns 404 IDENTITY_NOT_FOUND when unlinking a provider not linked even if only 1 identity exists", async () => {
    const harness = createSqliteD1Harness();
    try {
      const creds = await seedAuthenticatedUser(harness.db, "usr_ident_single_missing", [
        { provider: "github", providerUserId: "gh_only" },
      ]);
      const env = {
        DB: harness.db,
        APP_ORIGIN: TEST_ORIGIN,
        ENVIRONMENT: "production",
      };

      const res = await worker.fetch(
        buildDeleteRequest("/api/me/identities/google", creds),
        env,
      );
      expect(res.status).toBe(404);
      const body = (await res.json()) as ApiEnvelope<null>;
      expect(body.responseCode).toBe("IDENTITY_NOT_FOUND");

      const remaining = harness.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM user_identities WHERE user_id = 'usr_ident_single_missing'")
        .get() as { cnt: number };
      expect(remaining.cnt).toBe(1);

      const auditRows = harness.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'identity.unlink'")
        .get() as { cnt: number };
      expect(auditRows.cnt).toBe(0);
    } finally {
      harness.close();
    }
  });
});

describe("admin OTLP atomicity and missing-delete 404 guards", () => {
  it("leaves zero rows in otlp_destinations, encrypted_secrets, and audit_logs when OTLP secret encryption fails", async () => {
    const harness = createSqliteD1Harness();
    try {
      const creds = await seedAuthenticatedUser(
        harness.db,
        "usr_otlp_atom",
        [{ provider: "github", providerUserId: "otlp_admin" }],
        [{ provider: "github", providerUserId: "otlp_admin" }],
      );
      const env = {
        DB: harness.db,
        APP_ORIGIN: TEST_ORIGIN,
        ENVIRONMENT: "production",
        // Invalid key length (decodes to 5 bytes instead of 32) causes encryptWithAad to throw.
        CREDENTIAL_ENCRYPTION_KEY: "c2hvcnQ=",
      };

      const res = await worker.fetch(
        new Request(`${TEST_ORIGIN}/api/admin/observability/destinations`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: TEST_ORIGIN,
            Cookie: `__Host-session=${creds.sessionToken}; __Host-csrf=${creds.csrfToken}`,
            "X-CSRF-Token": creds.csrfToken,
          },
          body: JSON.stringify({
            name: "Broken Enc OTLP",
            endpointUrl: "https://otlp.example.com/v1/traces",
            authorization: "Bearer super-secret-value",
          }),
        }),
        env,
      );
      expect(res.status).toBe(500);

      const destCount = harness.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM otlp_destinations")
        .get() as { cnt: number };
      expect(destCount.cnt).toBe(0);

      const secretCount = harness.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM encrypted_secrets")
        .get() as { cnt: number };
      expect(secretCount.cnt).toBe(0);

      const auditCount = harness.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'otlp.create'")
        .get() as { cnt: number };
      expect(auditCount.cnt).toBe(0);
    } finally {
      harness.close();
    }
  });

  it("commits otlp_destinations and encrypted_secrets together and returns 404 without audit logs on missing deletes", async () => {
    const harness = createSqliteD1Harness();
    try {
      const creds = await seedAuthenticatedUser(
        harness.db,
        "usr_admin_del_404",
        [{ provider: "github", providerUserId: "del_admin" }],
        [{ provider: "github", providerUserId: "del_admin" }],
      );
      const validKey = btoa("0123456789abcdef0123456789abcdef");
      const env = {
        DB: harness.db,
        APP_ORIGIN: TEST_ORIGIN,
        ENVIRONMENT: "production",
        CREDENTIAL_ENCRYPTION_KEY: validKey,
      };

      // Deleting a nonexistent OTLP destination returns 404 and writes 0 audit logs.
      const missingDestRes = await worker.fetch(
        buildDeleteRequest("/api/admin/observability/destinations/otlp_does_not_exist", creds),
        env,
      );
      expect(missingDestRes.status).toBe(404);
      const missingDestBody = (await missingDestRes.json()) as ApiEnvelope<null>;
      expect(missingDestBody.responseCode).toBe("DESTINATION_NOT_FOUND");

      const otlpDeleteAuditsBefore = harness.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'otlp.delete'")
        .get() as { cnt: number };
      expect(otlpDeleteAuditsBefore.cnt).toBe(0);

      // Deleting a nonexistent secret returns 404 and writes 0 audit logs.
      const missingSecretRes = await worker.fetch(
        buildDeleteRequest("/api/admin/secrets/NONEXISTENT_KEY", creds),
        env,
      );
      expect(missingSecretRes.status).toBe(404);
      const missingSecretBody = (await missingSecretRes.json()) as ApiEnvelope<null>;
      expect(missingSecretBody.responseCode).toBe("SECRET_NOT_FOUND");

      const secretDeleteAuditsBefore = harness.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'secret.delete'")
        .get() as { cnt: number };
      expect(secretDeleteAuditsBefore.cnt).toBe(0);

      // Creating an OTLP destination with authorization commits both rows atomically.
      const createRes = await worker.fetch(
        new Request(`${TEST_ORIGIN}/api/admin/observability/destinations`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: TEST_ORIGIN,
            Cookie: `__Host-session=${creds.sessionToken}; __Host-csrf=${creds.csrfToken}`,
            "X-CSRF-Token": creds.csrfToken,
          },
          body: JSON.stringify({
            name: "Valid OTLP",
            endpointUrl: "https://otlp.example.com/v1/traces",
            authorization: "Bearer valid-token-1234",
          }),
        }),
        env,
      );
      expect(createRes.status).toBe(201);
      const createBody = (await createRes.json()) as ApiEnvelope<{ id: string; hasAuth: boolean }>;
      expect(createBody.data?.hasAuth).toBe(true);
      const createdId = createBody.data?.id ?? "";
      expect(createdId.startsWith("otlp_")).toBe(true);

      // Deleting the existing destination succeeds with 200 and writes 1 audit log.
      const deleteDestRes = await worker.fetch(
        buildDeleteRequest(`/api/admin/observability/destinations/${createdId}`, creds),
        env,
      );
      expect(deleteDestRes.status).toBe(200);
      const otlpDeleteAuditsAfter = harness.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'otlp.delete'")
        .get() as { cnt: number };
      expect(otlpDeleteAuditsAfter.cnt).toBe(1);

      // Upserting and deleting an existing secret succeeds with 200 and writes 1 audit log.
      const upsertRes = await worker.fetch(
        new Request(`${TEST_ORIGIN}/api/admin/secrets/TEST_SECRET_KEY`, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Origin: TEST_ORIGIN,
            Cookie: `__Host-session=${creds.sessionToken}; __Host-csrf=${creds.csrfToken}`,
            "X-CSRF-Token": creds.csrfToken,
          },
          body: JSON.stringify({ value: "secret-value-9999" }),
        }),
        env,
      );
      expect(upsertRes.status).toBe(200);

      const deleteSecretRes = await worker.fetch(
        buildDeleteRequest("/api/admin/secrets/TEST_SECRET_KEY", creds),
        env,
      );
      expect(deleteSecretRes.status).toBe(200);
      const secretDeleteAuditsAfter = harness.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'secret.delete'")
        .get() as { cnt: number };
      expect(secretDeleteAuditsAfter.cnt).toBe(1);
    } finally {
      harness.close();
    }
  });
});

describe("PATCH /api/me/preferences validation and partial updates", () => {
  it("rejects malformed, empty, non-object, and invalid payloads with HTTP 400 without modifying stored preferences or audit logs", async () => {
    const harness = createSqliteD1Harness();
    try {
      const creds = await seedAuthenticatedUser(harness.db, "usr_pref_invalid", [
        { provider: "github", providerUserId: "pref_invalid_1" },
      ]);
      const now = Date.now();
      await harness.db
        .prepare(
          `INSERT INTO user_preferences (user_id, moderation_opt_out, doc_intel_provider, updated_at)
           VALUES (?1, 1, 'azure', ?2)`,
        )
        .bind("usr_pref_invalid", now)
        .run();

      const env = {
        DB: harness.db,
        APP_ORIGIN: TEST_ORIGIN,
        ENVIRONMENT: "production",
      };

      const invalidBodies = [
        "",
        "{invalid-json",
        "null",
        "[]",
        '"sarvam"',
        "123",
        "{}",
        JSON.stringify({ unknownField: true }),
        JSON.stringify({ moderationOptOut: "true" }),
        JSON.stringify({ moderationOptOut: null }),
        JSON.stringify({ docIntelProvider: "openai" }),
        JSON.stringify({ docIntelProvider: "" }),
        JSON.stringify({ docIntelProvider: 42 }),
        JSON.stringify({ moderationOptOut: true, docIntelProvider: "invalid" }),
      ];

      for (const rawBody of invalidBodies) {
        const res = await worker.fetch(
          new Request(`${TEST_ORIGIN}/api/me/preferences`, {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Origin: TEST_ORIGIN,
              Cookie: `__Host-session=${creds.sessionToken}; __Host-csrf=${creds.csrfToken}`,
              "X-CSRF-Token": creds.csrfToken,
            },
            body: rawBody,
          }),
          env,
        );
        expect(res.status, `body=${rawBody}`).toBe(400);
        const body = (await res.json()) as ApiEnvelope<null>;
        expect(body.success).toBe(false);
        expect(body.responseCode).toBe("INVALID_PREFERENCES");
      }

      const stored = harness.sqlite
        .prepare("SELECT moderation_opt_out, doc_intel_provider FROM user_preferences WHERE user_id = ?")
        .get("usr_pref_invalid") as { moderation_opt_out: number; doc_intel_provider: string };
      expect(stored).toEqual({ moderation_opt_out: 1, doc_intel_provider: "azure" });

      const auditCount = harness.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'preferences.update'")
        .get() as { cnt: number };
      expect(auditCount.cnt).toBe(0);
    } finally {
      harness.close();
    }
  });

  it("applies schema defaults on first-time partial PATCH and preserves omitted columns on subsequent partial PATCHes", async () => {
    const harness = createSqliteD1Harness();
    try {
      const creds = await seedAuthenticatedUser(harness.db, "usr_pref_partial", [
        { provider: "github", providerUserId: "pref_partial_1" },
      ]);
      const env = {
        DB: harness.db,
        APP_ORIGIN: TEST_ORIGIN,
        ENVIRONMENT: "production",
      };

      const patchPrefs = (payload: Record<string, unknown>) =>
        worker.fetch(
          new Request(`${TEST_ORIGIN}/api/me/preferences`, {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Origin: TEST_ORIGIN,
              Cookie: `__Host-session=${creds.sessionToken}; __Host-csrf=${creds.csrfToken}`,
              "X-CSRF-Token": creds.csrfToken,
            },
            body: JSON.stringify(payload),
          }),
          env,
        );

      // First-time partial PATCH sets docIntelProvider and defaults moderationOptOut to false.
      const firstRes = await patchPrefs({ docIntelProvider: "azure" });
      expect(firstRes.status).toBe(200);
      const firstBody = (await firstRes.json()) as ApiEnvelope<{
        moderationOptOut: boolean;
        docIntelProvider: string;
      }>;
      expect(firstBody.data).toEqual({ moderationOptOut: false, docIntelProvider: "azure" });

      // Second partial PATCH updates moderationOptOut while preserving docIntelProvider = "azure".
      const secondRes = await patchPrefs({ moderationOptOut: true });
      expect(secondRes.status).toBe(200);
      const secondBody = (await secondRes.json()) as ApiEnvelope<{
        moderationOptOut: boolean;
        docIntelProvider: string;
      }>;
      expect(secondBody.data).toEqual({ moderationOptOut: true, docIntelProvider: "azure" });

      // Third partial PATCH updates docIntelProvider while preserving moderationOptOut = true.
      const thirdRes = await patchPrefs({ docIntelProvider: "sarvam" });
      expect(thirdRes.status).toBe(200);
      const thirdBody = (await thirdRes.json()) as ApiEnvelope<{
        moderationOptOut: boolean;
        docIntelProvider: string;
      }>;
      expect(thirdBody.data).toEqual({ moderationOptOut: true, docIntelProvider: "sarvam" });

      // Verify audit logs recorded the persisted values (including preserved omitted fields).
      const auditRows = harness.sqlite
        .prepare("SELECT diff_json FROM audit_logs WHERE action = 'preferences.update' ORDER BY rowid ASC")
        .all() as Array<{ diff_json: string }>;
      expect(auditRows).toHaveLength(3);
      expect(JSON.parse(auditRows[0]?.diff_json ?? "{}")).toEqual({
        moderationOptOut: false,
        docIntelProvider: "azure",
      });
      expect(JSON.parse(auditRows[1]?.diff_json ?? "{}")).toEqual({
        moderationOptOut: true,
        docIntelProvider: "azure",
      });
      expect(JSON.parse(auditRows[2]?.diff_json ?? "{}")).toEqual({
        moderationOptOut: true,
        docIntelProvider: "sarvam",
      });
    } finally {
      harness.close();
    }
  });
});

describe("POST /api/admin/observability/destinations/:id/test decryption guards", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns a safe failed test result without outbound fetch when stored OTLP secret cannot be decrypted or key is missing", async () => {
    const harness = createSqliteD1Harness();
    try {
      const creds = await seedAuthenticatedUser(
        harness.db,
        "usr_otlp_test_guard",
        [{ provider: "github", providerUserId: "otlp_test_admin" }],
        [{ provider: "github", providerUserId: "otlp_test_admin" }],
      );
      const originalKey = btoa("0123456789abcdef0123456789abcdef");
      const rotatedKey = btoa("fedcba9876543210fedcba9876543210");

      const createRes = await worker.fetch(
        new Request(`${TEST_ORIGIN}/api/admin/observability/destinations`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: TEST_ORIGIN,
            Cookie: `__Host-session=${creds.sessionToken}; __Host-csrf=${creds.csrfToken}`,
            "X-CSRF-Token": creds.csrfToken,
          },
          body: JSON.stringify({
            name: "Auth OTLP",
            endpointUrl: "https://otlp.example.com/v1/traces",
            authorization: "Bearer super-secret-otlp-token-9876",
          }),
        }),
        {
          DB: harness.db,
          APP_ORIGIN: TEST_ORIGIN,
          ENVIRONMENT: "production",
          CREDENTIAL_ENCRYPTION_KEY: originalKey,
        },
      );
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as ApiEnvelope<{ id: string }>;
      const destId = created.data?.id ?? "";
      expect(destId.startsWith("otlp_")).toBe(true);

      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));

      const makeTestReq = () =>
        new Request(`${TEST_ORIGIN}/api/admin/observability/destinations/${destId}/test`, {
          method: "POST",
          headers: {
            Origin: TEST_ORIGIN,
            Cookie: `__Host-session=${creds.sessionToken}; __Host-csrf=${creds.csrfToken}`,
            "X-CSRF-Token": creds.csrfToken,
          },
        });

      // 1. Rotated key causes decryption failure -> HTTP 200 okEnvelope with ok: false, no outbound fetch, no secret leak.
      const rotatedRes = await worker.fetch(makeTestReq(), {
        DB: harness.db,
        APP_ORIGIN: TEST_ORIGIN,
        ENVIRONMENT: "production",
        CREDENTIAL_ENCRYPTION_KEY: rotatedKey,
      });
      expect(rotatedRes.status).toBe(200);
      const rotatedBody = (await rotatedRes.json()) as ApiEnvelope<{
        destinationId: string;
        ok: boolean;
        error?: string;
      }>;
      expect(rotatedBody.success).toBe(true);
      expect(rotatedBody.data?.destinationId).toBe(destId);
      expect(rotatedBody.data?.ok).toBe(false);
      expect(typeof rotatedBody.data?.error).toBe("string");
      expect(rotatedBody.data?.error).not.toContain("super-secret-otlp-token");
      expect(fetchSpy).not.toHaveBeenCalled();

      // 2. Missing CREDENTIAL_ENCRYPTION_KEY with stored secret -> HTTP 200 okEnvelope with ok: false, no outbound fetch.
      const missingKeyRes = await worker.fetch(makeTestReq(), {
        DB: harness.db,
        APP_ORIGIN: TEST_ORIGIN,
        ENVIRONMENT: "production",
      });
      expect(missingKeyRes.status).toBe(200);
      const missingKeyBody = (await missingKeyRes.json()) as ApiEnvelope<{
        destinationId: string;
        ok: boolean;
        error?: string;
      }>;
      expect(missingKeyBody.success).toBe(true);
      expect(missingKeyBody.data?.destinationId).toBe(destId);
      expect(missingKeyBody.data?.ok).toBe(false);
      expect(typeof missingKeyBody.data?.error).toBe("string");
      expect(fetchSpy).not.toHaveBeenCalled();

      // 3. Valid key decrypts and sends the outbound request with the decrypted header.
      const validRes = await worker.fetch(makeTestReq(), {
        DB: harness.db,
        APP_ORIGIN: TEST_ORIGIN,
        ENVIRONMENT: "production",
        CREDENTIAL_ENCRYPTION_KEY: originalKey,
      });
      expect(validRes.status).toBe(200);
      const validBody = (await validRes.json()) as ApiEnvelope<{
        destinationId: string;
        ok: boolean;
      }>;
      expect(validBody.success).toBe(true);
      expect(validBody.data?.ok).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      harness.close();
    }
  });
});
