import type { AuthProvider, ExternalIdentity } from "./provider.js";

function readString(raw: Readonly<Record<string, unknown>>, key: string): string | null {
  const val = raw[key];
  return typeof val === "string" && val.length > 0 ? val : null;
}

/**
 * Built-in GitHub OAuth2 provider (minimal `read:user` scope, immutable numeric id).
 *
 * Example:
 * ```ts
 * const id = githubAuthProvider.mapProfile(userInfoJson);
 * ```
 */
export const githubAuthProvider: AuthProvider = {
  id: "github",
  displayName: "GitHub",
  iconKey: "github",
  defaultAuthorizeUrl: "https://github.com/login/oauth/authorize",
  defaultTokenUrl: "https://github.com/login/oauth/access_token",
  defaultUserInfoUrl: "https://api.github.com/user",
  defaultScopes: ["read:user"],
  requiresUserAgent: true,
  mapProfile(raw: Readonly<Record<string, unknown>>): ExternalIdentity {
    const rawId = raw["id"];
    const providerUserId =
      typeof rawId === "number" && Number.isFinite(rawId)
        ? String(rawId)
        : typeof rawId === "string" && rawId.length > 0
          ? rawId
          : null;
    if (providerUserId === null) {
      throw new Error("GitHub profile is missing immutable id.");
    }
    const displayName =
      readString(raw, "name") ?? readString(raw, "login") ?? providerUserId;
    return {
      provider: "github",
      providerUserId,
      displayName,
      avatarUrl: readString(raw, "avatar_url"),
    };
  },
};
