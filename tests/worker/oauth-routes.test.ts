import { describe, expect, it } from "vitest";
import {
  buildSetCookie,
  clearCookie,
  loadSession,
  parseCookieHeader,
  parseInitialAdminIdentities,
  readOAuthConfigsFromEnv,
} from "../../src/worker/auth.js";
import type { ApiEnvelope } from "../../src/shared/api-envelope.js";
import worker from "../../src/worker/index.js";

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
