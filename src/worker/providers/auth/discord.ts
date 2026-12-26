import type { AuthProvider, ExternalIdentity } from "./provider.js";

function readString(raw: Readonly<Record<string, unknown>>, key: string): string | null {
  const val = raw[key];
  return typeof val === "string" && val.length > 0 ? val : null;
}

/**
 * Built-in Discord OAuth2 provider (requests minimal `identify` scope only).
 *
 * Example:
 * ```ts
 * const id = discordAuthProvider.mapProfile(userInfoJson);
 * ```
 */
export const discordAuthProvider: AuthProvider = {
  id: "discord",
  displayName: "Discord",
  iconKey: "discord",
  defaultAuthorizeUrl: "https://discord.com/api/oauth2/authorize",
  defaultTokenUrl: "https://discord.com/api/oauth2/token",
  defaultUserInfoUrl: "https://discord.com/api/users/@me",
  defaultScopes: ["identify"],
  mapProfile(raw: Readonly<Record<string, unknown>>): ExternalIdentity {
    const providerUserId = readString(raw, "id");
    if (providerUserId === null) {
      throw new Error("Discord profile is missing numeric id.");
    }
    const displayName =
      readString(raw, "global_name") ?? readString(raw, "username") ?? providerUserId;
    const avatarHash = readString(raw, "avatar");
    const avatarUrl =
      avatarHash !== null
        ? `https://cdn.discordapp.com/avatars/${providerUserId}/${avatarHash}.png`
        : null;
    return {
      provider: "discord",
      providerUserId,
      displayName,
      avatarUrl,
    };
  },
};
