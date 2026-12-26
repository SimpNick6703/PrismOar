import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildSetCookie,
  clearCookie,
  exchangeOAuthCode,
  loadSession,
  OAUTH_STATE_COOKIE,
  parseCookieHeader,
  parseInitialAdminIdentities,
  readOAuthConfigsFromEnv,
  seedInitialAdmins,
} from "../../src/worker/auth.js";
import { discordAuthProvider } from "../../src/worker/providers/auth/discord.js";
import type { ApiEnvelope } from "../../src/shared/api-envelope.js";
import worker from "../../src/worker/index.js";
import { createSqliteD1Harness } from "./helpers/sqlite-d1.js";

const BASE_ENV = {
  APP_ORIGIN: "https://prismoar.simpnick6703.dpdns.org",
  ENVIRONMENT: "production",
  OAUTH_DISCORD_ENABLED: "true",
  OAUTH_DISCORD_CLIENT_ID: "discord-client-id",
  OAUTH_DISCORD_CLIENT_SECRET: "discord-client-secret",
  OAUTH_DISCORD_REDIRECT_URI: "https://prismoar.simpnick6703.dpdns.org/auth/discord/callback",
  OAUTH_GITHUB_ENABLED: "true",
  OAUTH_GITHUB_CLIENT_ID: "github-client-id",
  OAUTH_GITHUB_CLIENT_SECRET: "github-client-secret",
  OAUTH_GITHUB_REDIRECT_URI: "https://prismoar.simpnick6703.dpdns.org/auth/github/callback",
  INITIAL_ADMIN_IDENTITIES: "discord:12345, github:67890, badentry",
};

describe("auth cookie and env helpers", () => {
  it("builds hardened __Host- cookies without Domain attribute", () => {
    const cookie = buildSetCookie("__Host-session", "tok_abc", 3600, true);
    expect(cookie).toContain("__Host-session=tok_abc");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Path=/");
    expect(cookie).not.toContain("Domain=");

    const cleared = clearCookie("__Host-session", true);
    expect(cleared).toContain("Max-Age=0");
  });

  it("parses cookie headers and INITIAL_ADMIN_IDENTITIES safely", () => {
    const map = parseCookieHeader("__Host-session=abc; __Host-csrf=xyz=1");
    expect(map.get("__Host-session")).toBe("abc");
    expect(map.get("__Host-csrf")).toBe("xyz=1");

    expect(parseInitialAdminIdentities(BASE_ENV.INITIAL_ADMIN_IDENTITIES)).toEqual([
      { provider: "discord", providerUserId: "12345" },
      { provider: "github", providerUserId: "67890" },
    ]);
  });

  it("reads enabled OAuth configs from env without exposing missing ones", () => {
    const configs = readOAuthConfigsFromEnv(BASE_ENV);
    expect(configs.map((c) => c.id)).toEqual(["discord", "github"]);

    const partial = readOAuthConfigsFromEnv({
      ...BASE_ENV,
      OAUTH_GITHUB_CLIENT_SECRET: "",
    });
    expect(partial.map((c) => c.id)).toEqual(["discord"]);
  });
});

describe("live /auth/* and /api/me route guards", () => {
  it("lists enabled providers cleanly without secrets on GET /auth/providers", async () => {
    const res = await worker.fetch(
      new Request("https://prismoar.simpnick6703.dpdns.org/auth/providers"),
      BASE_ENV,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as ApiEnvelope<
      readonly { readonly id: string; readonly displayName: string; readonly iconKey: string }[]
    >;
    expect(body.success).toBe(true);
    expect(body.data).toEqual([
      { id: "discord", displayName: "Discord", iconKey: "discord" },
      { id: "github", displayName: "GitHub", iconKey: "github" },
    ]);
    expect(JSON.stringify(body)).not.toContain("discord-client-secret");
  });

  it("returns 401 UNAUTHENTICATED on GET /api/me without a session cookie", async () => {
    const res = await worker.fetch(
      new Request("https://prismoar.simpnick6703.dpdns.org/api/me"),
      BASE_ENV,
    );
    expect(res.status).toBe(401);
    const body = (await res.json()) as ApiEnvelope<null>;
    expect(body.success).toBe(false);
    expect(body.responseCode).toBe("UNAUTHENTICATED");
  });

  it("returns 403 on POST /auth/logout when CSRF/Origin are missing", async () => {
    const res = await worker.fetch(
      new Request("https://prismoar.simpnick6703.dpdns.org/auth/logout", {
        method: "POST",
      }),
      BASE_ENV,
    );
    expect(res.status).toBe(403);
  });

  it("returns 404 on unknown OAuth provider login", async () => {
    const res = await worker.fetch(
      new Request("https://prismoar.simpnick6703.dpdns.org/auth/unknown/login"),
      BASE_ENV,
    );
    expect(res.status).toBe(404);
  });

  it("loads session in 1 D1 query and executes GET /api/me in 2 D1 round-trips", async () => {
    const runSessionTest = async (opts: {
      isAdmin: number;
      previewRole: "user" | null;
      auditSettingValue: string | null;
    }) => {
      let d1RoundTrips = 0;
      const executedSql: string[] = [];

      const mockDb = {
        prepare(sql: string) {
          const stmt = {
            sql,
            bind() {
              return stmt;
            },
            async first<T>() {
              d1RoundTrips += 1;
              executedSql.push(sql);
              return {
                token_hash: "tok_hash_1",
                user_id: "usr_1",
                csrf_hash: "csrf_hash_1",
                preview_role: opts.previewRole,
                expires_at: Date.now() + 60_000,
                display_name: "Ada",
                avatar_url: null,
                is_admin: opts.isAdmin,
              } as unknown as T;
            },
          };
          return stmt;
        },
        async batch(stmts: D1PreparedStatement[]) {
          d1RoundTrips += 1;
          for (const s of stmts) {
            executedSql.push((s as unknown as { sql: string }).sql);
          }
          return [
            {
              success: true,
              results: [{ provider: "github", provider_user_id: "42" }],
              meta: {},
            },
            {
              success: true,
              results:
                opts.auditSettingValue !== null ? [{ value_json: opts.auditSettingValue }] : [],
              meta: {},
            },
          ];
        },
      } as unknown as D1Database;

      const cookieHeader = "__Host-session=valid_session_token_0123456789abcdef";
      const session = await loadSession(
        new Request("https://prismoar.simpnick6703.dpdns.org/api/me", {
          headers: { Cookie: cookieHeader },
        }),
        mockDb,
      );
      expect(session).not.toBeNull();
      expect(d1RoundTrips).toBe(1);
      expect(executedSql[0]).toContain("EXISTS(");

      d1RoundTrips = 0;
      executedSql.length = 0;

      const res = await worker.fetch(
        new Request("https://prismoar.simpnick6703.dpdns.org/api/me", {
          headers: { Cookie: cookieHeader },
        }),
        { ...BASE_ENV, DB: mockDb },
      );
      expect(res.status).toBe(200);
      expect(d1RoundTrips).toBe(2);
      expect(executedSql.some((q) => q.includes("FROM user_identities") && q.includes("LIMIT 20"))).toBe(true);

      const body = (await res.json()) as ApiEnvelope<{
        actualRole: string;
        effectiveRole: string;
        previewRole: string | null;
        identities: ReadonlyArray<{ provider: string; providerUserId: string }>;
        features: { userAuditLogEnabled: boolean };
      }>;
      return body;
    };

    const adminBody = await runSessionTest({
      isAdmin: 1,
      previewRole: null,
      auditSettingValue: null,
    });
    expect(adminBody.data?.actualRole).toBe("admin");
    expect(adminBody.data?.effectiveRole).toBe("admin");
    expect(adminBody.data?.features.userAuditLogEnabled).toBe(true);
    expect(adminBody.data?.identities).toEqual([{ provider: "github", providerUserId: "42" }]);

    const previewBody = await runSessionTest({
      isAdmin: 1,
      previewRole: "user",
      auditSettingValue: "false",
    });
    expect(previewBody.data?.actualRole).toBe("admin");
    expect(previewBody.data?.effectiveRole).toBe("user");
    expect(previewBody.data?.previewRole).toBe("user");
    expect(previewBody.data?.features.userAuditLogEnabled).toBe(false);

    const userBody = await runSessionTest({
      isAdmin: 0,
      previewRole: null,
      auditSettingValue: "true",
    });
    expect(userBody.data?.actualRole).toBe("user");
    expect(userBody.data?.effectiveRole).toBe("user");
    expect(userBody.data?.features.userAuditLogEnabled).toBe(true);
  });
});

describe("exchangeOAuthCode runtime JSON validation", () => {
  const oauthConfig = {
    id: "discord",
    displayName: "Discord",
    enabled: true,
    clientId: "cid",
    clientSecret: "csecret",
    authorizeUrl: "https://discord.com/oauth2/authorize",
    tokenUrl: "https://discord.com/api/oauth2/token",
    userInfoUrl: "https://discord.com/api/users/@me",
    scopes: ["identify"],
    redirectUri: "https://prismoar.simpnick6703.dpdns.org/auth/discord/callback",
    usePkce: true,
  } as const;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("throws a descriptive error when token endpoint returns non-object JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(["not", "an", "object"]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );

    await expect(
      exchangeOAuthCode(discordAuthProvider, oauthConfig, "code-123", "verifier-123"),
    ).rejects.toThrow("OAuth provider returned a non-object token response.");
  });

  it("throws a descriptive error when userinfo endpoint returns non-object JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ access_token: "tok-123" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify("plain-string-profile"), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        ),
    );

    await expect(
      exchangeOAuthCode(discordAuthProvider, oauthConfig, "code-123", "verifier-123"),
    ).rejects.toThrow("OAuth provider returned a non-object profile response.");
  });
});

interface MockPreparedStatement {
  readonly sql: string;
  readonly bindings: readonly unknown[];
  bind: (...values: unknown[]) => MockPreparedStatement;
  first: <T>() => Promise<T | null>;
  run: () => Promise<{ success: boolean }>;
}

interface MockD1Controller {
  readonly db: D1Database;
  readonly adminSeedBatches: readonly (readonly MockPreparedStatement[])[];
  readonly allBatches: readonly (readonly MockPreparedStatement[])[];
}

function createMockD1(options?: {
  onAdminSeedBatch?: (
    stmts: readonly MockPreparedStatement[],
  ) => Promise<D1Result<unknown>[]>;
  existingUserId?: string | null;
}): MockD1Controller {
  const adminSeedBatches: (readonly MockPreparedStatement[])[] = [];
  const allBatches: (readonly MockPreparedStatement[])[] = [];

  const dbLike = {
    prepare(sql: string): MockPreparedStatement {
      let boundValues: readonly unknown[] = [];
      const stmt: MockPreparedStatement = {
        sql,
        get bindings(): readonly unknown[] {
          return boundValues;
        },
        bind(...values: unknown[]): MockPreparedStatement {
          boundValues = values;
          return stmt;
        },
        async first<T>(): Promise<T | null> {
          if (sql.includes("DELETE FROM oauth_states")) {
            return { pkce_verifier: "pkce-verifier-123" } as unknown as T;
          }
          if (sql.includes("SELECT user_id FROM user_identities")) {
            if (options?.existingUserId) {
              return { user_id: options.existingUserId } as unknown as T;
            }
            return null;
          }
          return null;
        },
        async run(): Promise<{ success: boolean }> {
          return { success: true };
        },
      };
      return stmt;
    },
    async batch(
      stmts: readonly MockPreparedStatement[],
    ): Promise<D1Result<unknown>[]> {
      allBatches.push(stmts);
      const isAdminSeed =
        stmts.length > 0 && stmts.some((s) => s.sql.includes("admin_allowlist"));
      if (isAdminSeed) {
        adminSeedBatches.push(stmts);
        if (options?.onAdminSeedBatch !== undefined) {
          return options.onAdminSeedBatch(stmts);
        }
      }
      return stmts.map(
        () =>
          ({
            results: [],
            success: true,
            meta: {},
          }) as unknown as D1Result<unknown>,
      );
    },
  };

  return {
    db: dbLike as unknown as D1Database,
    adminSeedBatches,
    allBatches,
  };
}

function createDeferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("seedInitialAdmins isolate memoization", () => {
  it("runs db.batch once across repeated calls on one D1Database instance", async () => {
    const mock = createMockD1();
    await seedInitialAdmins(mock.db, "discord:12345, github:67890");
    await seedInitialAdmins(mock.db, "discord:12345, github:67890");
    await seedInitialAdmins(mock.db, "  DISCORD:12345 , github:67890 , badentry ");

    expect(mock.adminSeedBatches).toHaveLength(1);
    expect(mock.adminSeedBatches[0]).toHaveLength(3);
  });

  it("isolates memoization across distinct D1Database instances", async () => {
    const mockA = createMockD1();
    const mockB = createMockD1();

    await seedInitialAdmins(mockA.db, "discord:12345");
    await seedInitialAdmins(mockB.db, "discord:12345");

    expect(mockA.adminSeedBatches).toHaveLength(1);
    expect(mockB.adminSeedBatches).toHaveLength(1);
  });

  it("re-runs db.batch when INITIAL_ADMIN_IDENTITIES changes", async () => {
    const mock = createMockD1();

    await seedInitialAdmins(mock.db, "discord:12345");
    await seedInitialAdmins(mock.db, "discord:12345, github:67890");
    await seedInitialAdmins(mock.db, "discord:12345, github:67890");

    expect(mock.adminSeedBatches).toHaveLength(2);
  });

  it("deduplicates concurrent cold-start calls into a single db.batch", async () => {
    const batchStarted = createDeferred<void>();
    const deferred = createDeferred<D1Result<unknown>[]>();
    const mock = createMockD1({
      onAdminSeedBatch: () => {
        batchStarted.resolve();
        return deferred.promise;
      },
    });

    const p1 = seedInitialAdmins(mock.db, "discord:12345");
    const p2 = seedInitialAdmins(mock.db, "discord:12345");
    await batchStarted.promise;
    expect(mock.adminSeedBatches).toHaveLength(1);

    deferred.resolve([]);
    await Promise.all([p1, p2]);
    expect(mock.adminSeedBatches).toHaveLength(1);
  });

  it("evicts rejected promises so transient D1 failures retry on the next call", async () => {
    let attempts = 0;
    const mock = createMockD1({
      onAdminSeedBatch: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("transient D1 error");
        }
        return [];
      },
    });

    await expect(seedInitialAdmins(mock.db, "discord:12345")).rejects.toThrow(
      "transient D1 error",
    );
    await seedInitialAdmins(mock.db, "discord:12345");
    await seedInitialAdmins(mock.db, "discord:12345");

    expect(attempts).toBe(2);
    expect(mock.adminSeedBatches).toHaveLength(2);
  });

  it("returns early without calling db.batch for empty or invalid configs", async () => {
    const mock = createMockD1();

    await seedInitialAdmins(mock.db, undefined);
    await seedInitialAdmins(mock.db, "");
    await seedInitialAdmins(mock.db, "   ");
    await seedInitialAdmins(mock.db, "badentry, :missing, provider:");

    expect(mock.adminSeedBatches).toHaveLength(0);
    expect(mock.allBatches).toHaveLength(0);
  });
});

describe("GET /auth/:provider/callback seeding memoization and deferred execution", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function mockSuccessfulGitHubOAuthFetch(): ReturnType<typeof vi.spyOn> {
    return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "https://github.com/login/oauth/access_token") {
        return new Response(JSON.stringify({ access_token: "gho_test_token" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/user") {
        return new Response(
          JSON.stringify({
            id: 67890,
            login: "octocat",
            name: "Octocat",
            avatar_url: "https://avatars.githubusercontent.com/u/67890",
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
  }

  function buildCallbackRequest(state: string): Request {
    return new Request(
      `https://prismoar.simpnick6703.dpdns.org/auth/github/callback?code=oauth_code_1&state=${state}`,
      {
        headers: {
          Cookie: `${OAUTH_STATE_COOKIE}=${state}`,
        },
      },
    );
  }

  it("executes 1 admin-seed db.batch across N warm logins on one isolate", async () => {
    mockSuccessfulGitHubOAuthFetch();
    const mock = createMockD1({ existingUserId: "usr_existing" });
    const env = { ...BASE_ENV, DB: mock.db };

    const loginCount = 5;
    for (let i = 0; i < loginCount; i += 1) {
      const res = await worker.fetch(buildCallbackRequest(`state_${i}`), env);
      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe("/");
    }

    expect(mock.adminSeedBatches).toHaveLength(1);
  });

  it("defers admin seeding until after exchangeOAuthCode succeeds", async () => {
    const events: string[] = [];
    const mock = createMockD1({
      existingUserId: "usr_existing",
      onAdminSeedBatch: async () => {
        events.push("admin_seed");
        return [];
      },
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "https://github.com/login/oauth/access_token") {
        events.push("oauth_token");
        return new Response(JSON.stringify({ access_token: "gho_test_token" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/user") {
        events.push("oauth_user");
        return new Response(JSON.stringify({ id: 67890, login: "octocat" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const res = await worker.fetch(buildCallbackRequest("state_order"), {
      ...BASE_ENV,
      DB: mock.db,
    });

    expect(res.status).toBe(302);
    expect(events).toEqual(["oauth_token", "oauth_user", "admin_seed"]);
    expect(mock.adminSeedBatches).toHaveLength(1);
  });

  it("does not run admin seeding when exchangeOAuthCode fails with 502", async () => {
    const mock = createMockD1({ existingUserId: "usr_existing" });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("provider error", { status: 500 }),
    );

    const res = await worker.fetch(buildCallbackRequest("state_502"), {
      ...BASE_ENV,
      DB: mock.db,
    });

    expect(res.status).toBe(502);
    const body = (await res.json()) as ApiEnvelope<null>;
    expect(body.success).toBe(false);
    expect(body.responseCode).toBe("OAUTH_EXCHANGE_FAILED");
    expect(mock.adminSeedBatches).toHaveLength(0);

    // Confirm a subsequent successful login runs seeding once.
    fetchSpy.mockRestore();
    mockSuccessfulGitHubOAuthFetch();
    const retryRes = await worker.fetch(buildCallbackRequest("state_retry"), {
      ...BASE_ENV,
      DB: mock.db,
    });
    expect(retryRes.status).toBe(302);
    expect(mock.adminSeedBatches).toHaveLength(1);
  });

  it("propagates D1 seeding failures as 500 server errors when OAuth exchange succeeds", async () => {
    mockSuccessfulGitHubOAuthFetch();
    const mock = createMockD1({
      onAdminSeedBatch: async () => {
        throw new Error("D1 write failure");
      },
    });

    const res = await worker.fetch(buildCallbackRequest("state_500"), {
      ...BASE_ENV,
      DB: mock.db,
    });

    expect(res.status).toBe(500);
    const body = (await res.json()) as ApiEnvelope<null>;
    expect(body.success).toBe(false);
  });
});

interface SessionCreds {
  readonly session: string;
  readonly csrf: string;
}

function extractSetCookies(res: Response): Map<string, string> {
  const result = new Map<string, string>();
  const getSetCookie = (res.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const rawCookies = typeof getSetCookie === "function" ? getSetCookie.call(res.headers) : [];
  for (const raw of rawCookies) {
    const firstPart = raw.split(";")[0] ?? "";
    const eq = firstPart.indexOf("=");
    if (eq > 0) {
      result.set(firstPart.slice(0, eq).trim(), firstPart.slice(eq + 1).trim());
    }
  }
  return result;
}

async function performGitHubOAuthLogin(
  env: typeof BASE_ENV & { readonly DB: D1Database },
  code: string,
): Promise<{ readonly callbackRes: Response; readonly creds: SessionCreds | null }> {
  const loginRes = await worker.fetch(
    new Request(`${env.APP_ORIGIN}/auth/github/login`),
    env,
  );
  expect(loginRes.status).toBe(302);
  const location = loginRes.headers.get("Location") ?? "";
  const authorizeUrl = new URL(location);
  const state = authorizeUrl.searchParams.get("state") ?? "";
  expect(state.length).toBeGreaterThan(0);

  const loginCookies = extractSetCookies(loginRes);
  const stateCookie = loginCookies.get("__Host-oauth-state") ?? "";
  expect(stateCookie).toBe(state);

  const callbackRes = await worker.fetch(
    new Request(
      `${env.APP_ORIGIN}/auth/github/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
      {
        headers: {
          Cookie: `__Host-oauth-state=${stateCookie}`,
        },
      },
    ),
    env,
  );

  const callbackCookies = extractSetCookies(callbackRes);
  const session = callbackCookies.get("__Host-session");
  const csrf = callbackCookies.get("__Host-csrf");
  const creds =
    session !== undefined && csrf !== undefined ? { session, csrf } : null;
  return { callbackRes, creds };
}

describe("one-time bootstrap admin seeding", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("does not re-insert a revoked bootstrap admin on subsequent OAuth logins", async () => {
    const harness = createSqliteD1Harness();
    try {
      const env = {
        ...BASE_ENV,
        DB: harness.db,
        INITIAL_ADMIN_IDENTITIES: "github:1001,github:1002",
      };

      const usersByCode = new Map<string, { readonly id: number; readonly login: string }>([
        ["code-1001", { id: 1001, login: "admin1001" }],
        ["code-1002", { id: 1002, login: "admin1002" }],
        ["code-9999", { id: 9999, login: "user9999" }],
      ]);

      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
          const url = String(input);
          if (url.includes("github.com/login/oauth/access_token")) {
            const params = new URLSearchParams(String(init?.body ?? ""));
            const code = params.get("code") ?? "";
            return new Response(JSON.stringify({ access_token: `tok_${code}` }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (url.includes("api.github.com/user")) {
            const headers = new Headers(init?.headers);
            const authHeader = headers.get("Authorization") ?? "";
            const code = authHeader.replace(/^Bearer tok_/, "");
            const profile = usersByCode.get(code);
            if (profile === undefined) {
              return new Response("not found", { status: 404 });
            }
            return new Response(
              JSON.stringify({ id: profile.id, login: profile.login, name: profile.login }),
              {
                status: 200,
                headers: { "Content-Type": "application/json" },
              },
            );
          }
          return new Response("unexpected fetch", { status: 500 });
        }),
      );

      const login1001 = await performGitHubOAuthLogin(env, "code-1001");
      expect(login1001.callbackRes.status).toBe(302);
      expect(login1001.creds).not.toBeNull();

      const login1002 = await performGitHubOAuthLogin(env, "code-1002");
      expect(login1002.callbackRes.status).toBe(302);
      expect(login1002.creds).not.toBeNull();

      const creds1001 = login1001.creds as SessionCreds;
      const creds1002 = login1002.creds as SessionCreds;

      const revokeRes = await worker.fetch(
        new Request(`${env.APP_ORIGIN}/api/admin/admins/github/1001`, {
          method: "DELETE",
          headers: {
            Origin: env.APP_ORIGIN,
            Cookie: `__Host-session=${creds1002.session}; __Host-csrf=${creds1002.csrf}`,
            "X-CSRF-Token": creds1002.csrf,
          },
        }),
        env,
      );
      expect(revokeRes.status).toBe(200);
      const revokeBody = (await revokeRes.json()) as ApiEnvelope<{ removed: boolean }>;
      expect(revokeBody.data?.removed).toBe(true);

      const adminsCheckBefore = await worker.fetch(
        new Request(`${env.APP_ORIGIN}/api/admin/admins`, {
          headers: {
            Cookie: `__Host-session=${creds1001.session}`,
          },
        }),
        env,
      );
      expect(adminsCheckBefore.status).toBe(403);

      const login9999 = await performGitHubOAuthLogin(env, "code-9999");
      expect(login9999.callbackRes.status).toBe(302);

      const allowlistRow = harness.sqlite
        .prepare(
          "SELECT provider, provider_user_id FROM admin_allowlist WHERE provider = ? AND provider_user_id = ?",
        )
        .get("github", "1001");
      expect(allowlistRow).toBeUndefined();

      const adminsCheckAfter = await worker.fetch(
        new Request(`${env.APP_ORIGIN}/api/admin/admins`, {
          headers: {
            Cookie: `__Host-session=${creds1001.session}`,
          },
        }),
        env,
      );
      expect(adminsCheckAfter.status).toBe(403);

      const viewAsAfter = await worker.fetch(
        new Request(`${env.APP_ORIGIN}/api/admin/view-as`, {
          method: "POST",
          headers: {
            Origin: env.APP_ORIGIN,
            "Content-Type": "application/json",
            Cookie: `__Host-session=${creds1001.session}; __Host-csrf=${creds1001.csrf}`,
            "X-CSRF-Token": creds1001.csrf,
          },
          body: JSON.stringify({ role: "user" }),
        }),
        env,
      );
      expect(viewAsAfter.status).toBe(403);
    } finally {
      harness.close();
    }
  });

  it("defers bootstrap seeding until OAuth code exchange succeeds", async () => {
    const harness = createSqliteD1Harness();
    try {
      const env = {
        ...BASE_ENV,
        DB: harness.db,
        INITIAL_ADMIN_IDENTITIES: "github:1001",
      };

      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>().mockResolvedValue(new Response("upstream error", { status: 500 })),
      );

      const failed = await performGitHubOAuthLogin(env, "bad-code");
      expect(failed.callbackRes.status).toBe(502);

      const adminCount = harness.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM admin_allowlist")
        .get() as { cnt: number };
      expect(adminCount.cnt).toBe(0);

      const sentinel = harness.sqlite
        .prepare("SELECT key FROM app_settings WHERE key = 'auth.initial_admins_seeded'")
        .get();
      expect(sentinel).toBeUndefined();
    } finally {
      harness.close();
    }
  });

  it("does not mark bootstrap seeded when INITIAL_ADMIN_IDENTITIES is empty", async () => {
    const harness = createSqliteD1Harness();
    try {
      await seedInitialAdmins(harness.db, undefined);
      await seedInitialAdmins(harness.db, "   ");

      const sentinel = harness.sqlite
        .prepare("SELECT key FROM app_settings WHERE key = 'auth.initial_admins_seeded'")
        .get();
      expect(sentinel).toBeUndefined();
    } finally {
      harness.close();
    }
  });

  it("marks sentinel without re-inserting bootstrap admins when admin_allowlist already has rows", async () => {
    const harness = createSqliteD1Harness();
    try {
      harness.sqlite
        .prepare(
          `INSERT INTO admin_allowlist (provider, provider_user_id, note, added_by, created_at)
           VALUES ('github', '1002', 'existing', 'admin', 1700000000000)`,
        )
        .run();

      await seedInitialAdmins(harness.db, "github:1001,github:1002");

      const revokedRow = harness.sqlite
        .prepare(
          "SELECT provider, provider_user_id FROM admin_allowlist WHERE provider = 'github' AND provider_user_id = '1001'",
        )
        .get();
      expect(revokedRow).toBeUndefined();

      const sentinel = harness.sqlite
        .prepare("SELECT value_json FROM app_settings WHERE key = 'auth.initial_admins_seeded'")
        .get() as { value_json: string } | undefined;
      expect(sentinel?.value_json).toBe("true");
    } finally {
      harness.close();
    }
  });
});
