import { describe, expect, it } from "vitest";
import {
  buildAuthorizationUrl,
  createAuthRegistry,
  type OAuthProviderConfig,
} from "../../src/worker/providers/auth/registry.js";
import { discordAuthProvider } from "../../src/worker/providers/auth/discord.js";
import { githubAuthProvider } from "../../src/worker/providers/auth/github.js";
import { createGenericOidcProvider } from "../../src/worker/providers/auth/generic-oidc.js";
import { computeEffectiveRole } from "../../src/worker/rbac.js";

describe("pluggable AuthProvider registry", () => {
  it("lists only enabled providers and maps Discord/GitHub immutable numeric IDs", () => {
    const registry = createAuthRegistry([discordAuthProvider, githubAuthProvider]);
    expect(registry.listEnabled(["discord"])).toEqual([
      { id: "discord", displayName: "Discord", iconKey: "discord" },
    ]);

    const discordIdentity = discordAuthProvider.mapProfile({
      id: "123456789012345678",
      username: "learner",
      global_name: "Learner Name",
      avatar: "abc123",
    });
    expect(discordIdentity).toEqual({
      provider: "discord",
      providerUserId: "123456789012345678",
      displayName: "Learner Name",
      avatarUrl: "https://cdn.discordapp.com/avatars/123456789012345678/abc123.png",
    });

    const githubIdentity = githubAuthProvider.mapProfile({
      id: 424242,
      login: "octolearner",
      name: "Octo Learner",
      avatar_url: "https://avatars.githubusercontent.com/u/424242",
    });
    expect(githubIdentity).toEqual({
      provider: "github",
      providerUserId: "424242",
      displayName: "Octo Learner",
      avatarUrl: "https://avatars.githubusercontent.com/u/424242",
    });
    expect(githubAuthProvider.defaultScopes).toEqual(["read:user"]);
  });

  it("supports a generic OIDC provider via JSON field path mapping", () => {
    const oidc = createGenericOidcProvider({
      id: "custom-oidc",
      displayName: "Custom OIDC",
      idPath: "sub",
      namePath: "profile.name",
      avatarPath: "profile.picture",
    });
    const identity = oidc.mapProfile({
      sub: "oidc-user-99",
      profile: { name: "Ada", picture: "https://example.com/ada.png" },
    });
    expect(identity.providerUserId).toBe("oidc-user-99");
    expect(identity.displayName).toBe("Ada");
    expect(identity.avatarUrl).toBe("https://example.com/ada.png");
  });

  it("builds safe PKCE authorization URLs and rejects mismatched redirectUri origins", () => {
    const config: OAuthProviderConfig = {
      id: "discord",
      displayName: "Discord",
      enabled: true,
      authorizeUrl: "https://discord.com/api/oauth2/authorize",
      tokenUrl: "https://discord.com/api/oauth2/token",
      userInfoUrl: "https://discord.com/api/users/@me",
      scopes: ["identify"],
      clientId: "cid",
      clientSecret: "csecret",
      redirectUri: "https://prismoar.simpnick6703.dpdns.org/auth/discord/callback",
      usePkce: true,
    };

    const url = buildAuthorizationUrl(config, {
      appOrigin: "https://prismoar.simpnick6703.dpdns.org",
      state: "opaque-state-123456",
      codeChallenge: "challenge-xyz",
    });
    expect(url.startsWith("https://discord.com/api/oauth2/authorize?")).toBe(true);
    expect(url).toContain("state=opaque-state-123456");
    expect(url).toContain("code_challenge=challenge-xyz");

    expect(() =>
      buildAuthorizationUrl(
        { ...config, redirectUri: "https://evil.example.com/auth/discord/callback" },
        {
          appOrigin: "https://prismoar.simpnick6703.dpdns.org",
          state: "opaque-state-123456",
        },
      ),
    ).toThrow();
  });
});

describe("RBAC effectiveRole and View As User", () => {
  it("demotes admin to user when previewRole is user, never elevates user to admin", () => {
    expect(computeEffectiveRole("admin", null)).toBe("admin");
    expect(computeEffectiveRole("admin", "user")).toBe("user");
    expect(computeEffectiveRole("user", null)).toBe("user");
    expect(computeEffectiveRole("user", "user")).toBe("user");
  });
});
