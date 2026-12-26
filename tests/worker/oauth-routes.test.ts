import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildSetCookie,
  clearCookie,
  exchangeOAuthCode,
  parseCookieHeader,
  parseInitialAdminIdentities,
  readOAuthConfigsFromEnv,
} from "../../src/worker/auth.js";
import { discordAuthProvider } from "../../src/worker/providers/auth/discord.js";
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
