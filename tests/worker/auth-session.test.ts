import { describe, expect, it, vi } from "vitest";
import {
  exchangeOAuthCode,
  loadSession,
  seedInitialAdmins,
} from "../../src/worker/auth.js";
import { githubAuthProvider } from "../../src/worker/providers/auth/github.js";
import { createSqliteD1, seedUserSession } from "./helpers/sqlite-d1.js";

describe("auth session loading, admin seeding, and OAuth code exchange", () => {
  it("seeds initial admins idempotently and resolves actualRole vs effectiveRole with preview_role", async () => {
    const db = createSqliteD1();
    try {
      await seedInitialAdmins(db, "github:gh_admin_1, google:goog_admin_2");
      await seedInitialAdmins(db, "github:gh_admin_1");

      const allowCount = await db
        .prepare(`SELECT COUNT(*) AS cnt FROM admin_allowlist`)
        .first<{ cnt: number }>();
      expect(allowCount?.cnt).toBe(2);

      const adminPreview = await seedUserSession(db, {
        provider: "github",
        providerUserId: "gh_admin_1",
        previewRole: "user",
      });

      const loaded = await loadSession(
        new Request("https://prismoar.example.com/api/me", {
          headers: { Cookie: adminPreview.cookieHeader },
        }),
        db,
      );
      expect(loaded).not.toBeNull();
      expect(loaded?.actualRole).toBe("admin");
      expect(loaded?.previewRole).toBe("user");
      expect(loaded?.effectiveRole).toBe("user");

      // Expired session returns null.
      await db
        .prepare(`UPDATE sessions SET expires_at = 1 WHERE user_id = ?1`)
        .bind(adminPreview.userId)
        .run();
      const expired = await loadSession(
        new Request("https://prismoar.example.com/api/me", {
          headers: { Cookie: adminPreview.cookieHeader },
        }),
        db,
      );
      expect(expired).toBeNull();
    } finally {
      db.close();
    }
  });

  it("exchanges an OAuth code for mapped external identity using safe outbound fetch headers", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      expect(headers.get("User-Agent")).toBe("PrismOar/1.0");
      expect(init?.redirect).toBe("manual");

      if (url === "https://github.com/login/oauth/access_token") {
        return new Response(JSON.stringify({ access_token: "ephemeral-gh-token" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/user") {
        expect(headers.get("Authorization")).toBe("Bearer ephemeral-gh-token");
        return new Response(
          JSON.stringify({
            id: 424242,
            login: "octolearner",
            name: "Octo Learner",
            avatar_url: "https://avatars.githubusercontent.com/u/424242",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("unexpected", { status: 404 });
    });

    const identity = await exchangeOAuthCode(
      githubAuthProvider,
      {
        id: "github",
        displayName: "GitHub",
        enabled: true,
        usePkce: true,
        clientId: "cid",
        clientSecret: "csec",
        redirectUri: "https://prismoar.example.com/auth/github/callback",
        authorizeUrl: "https://github.com/login/oauth/authorize",
        tokenUrl: "https://github.com/login/oauth/access_token",
        userInfoUrl: "https://api.github.com/user",
        scopes: ["read:user"],
      },
      "oauth-code-123",
      "pkce-verifier-xyz",
    );

    expect(identity.provider).toBe("github");
    expect(identity.providerUserId).toBe("424242");
    expect(identity.displayName).toBe("Octo Learner");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
