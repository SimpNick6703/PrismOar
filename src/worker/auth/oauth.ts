import { parseRecord } from "../../shared/runtime-guards.js";
import { generateOpaqueToken } from "../crypto.js";
import type { AppEnv } from "../env.js";
import { readBoundedResponseJson, safeFetch } from "../outbound-fetch.js";
import { discordAuthProvider } from "../providers/auth/discord.js";
import { githubAuthProvider } from "../providers/auth/github.js";
import type {
  AuthProvider,
  ExternalIdentity,
  OAuthProviderConfig,
} from "../providers/auth/provider.js";
import { createAuthRegistry } from "../providers/auth/registry.js";
import { assertSafeHttpsUrl } from "../security.js";

const MAX_OAUTH_RESPONSE_BYTES = 64 * 1024;

const BUILTIN_PROVIDERS: readonly AuthProvider[] = [
  discordAuthProvider,
  githubAuthProvider,
];

export const AUTH_REGISTRY = createAuthRegistry(BUILTIN_PROVIDERS);

/**
 * Reads enabled and completely configured built-in OAuth provider configs from Worker env.
 *
 * Example:
 * ```ts
 * const providers = readOAuthConfigsFromEnv(env);
 * ```
 */
export function readOAuthConfigsFromEnv(env: AppEnv): readonly OAuthProviderConfig[] {
  const out: OAuthProviderConfig[] = [];
  const specs: readonly {
    readonly provider: AuthProvider;
    readonly enabled: string | undefined;
    readonly clientId: string | undefined;
    readonly clientSecret: string | undefined;
    readonly redirectUri: string | undefined;
  }[] = [
    {
      provider: discordAuthProvider,
      enabled: env.OAUTH_DISCORD_ENABLED,
      clientId: env.OAUTH_DISCORD_CLIENT_ID,
      clientSecret: env.OAUTH_DISCORD_CLIENT_SECRET,
      redirectUri: env.OAUTH_DISCORD_REDIRECT_URI,
    },
    {
      provider: githubAuthProvider,
      enabled: env.OAUTH_GITHUB_ENABLED,
      clientId: env.OAUTH_GITHUB_CLIENT_ID,
      clientSecret: env.OAUTH_GITHUB_CLIENT_SECRET,
      redirectUri: env.OAUTH_GITHUB_REDIRECT_URI,
    },
  ];

  for (const spec of specs) {
    if (spec.enabled === "false") {
      continue;
    }
    const clientId = spec.clientId?.trim() ?? "";
    const clientSecret = spec.clientSecret?.trim() ?? "";
    const redirectUri = spec.redirectUri?.trim() ?? "";
    if (clientId.length === 0 || clientSecret.length === 0 || redirectUri.length === 0) {
      continue;
    }
    out.push({
      id: spec.provider.id,
      displayName: spec.provider.displayName,
      enabled: true,
      authorizeUrl: spec.provider.defaultAuthorizeUrl,
      tokenUrl: spec.provider.defaultTokenUrl,
      userInfoUrl: spec.provider.defaultUserInfoUrl,
      scopes: spec.provider.defaultScopes,
      clientId,
      clientSecret,
      redirectUri,
      usePkce: true,
    });
  }
  return out;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Generates a PKCE S256 verifier and challenge pair using WebCrypto.
 *
 * Example:
 * ```ts
 * const { verifier, challenge } = await generatePkcePair();
 * ```
 */
export async function generatePkcePair(): Promise<{
  readonly verifier: string;
  readonly challenge: string;
}> {
  const verifier = generateOpaqueToken();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: bytesToBase64Url(new Uint8Array(digest)) };
}

/**
 * Exchanges an OAuth authorization code for profile identity and discards
 * vendor access/refresh tokens immediately.
 *
 * Example:
 * ```ts
 * const identity = await exchangeOAuthCode(provider, config, code, verifier);
 * ```
 */
export async function exchangeOAuthCode(
  provider: AuthProvider,
  config: OAuthProviderConfig,
  code: string,
  pkceVerifier: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<ExternalIdentity> {
  const tokenUrl = assertSafeHttpsUrl(config.tokenUrl).toString();
  const userInfoUrl = assertSafeHttpsUrl(config.userInfoUrl).toString();

  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: config.redirectUri,
    client_id: config.clientId,
    client_secret: config.clientSecret,
  });
  if (pkceVerifier !== null && pkceVerifier.length > 0) {
    form.set("code_verifier", pkceVerifier);
  }

  const tokenJson = await safeFetch(
    tokenUrl,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
      timeoutMs: 8_000,
      fetchImpl,
    },
    async (tokenRes): Promise<Record<string, unknown>> => {
      if (!tokenRes.ok) {
        throw new Error(`OAuth token exchange failed (${tokenRes.status}).`);
      }
      const rawTokenJson: unknown = await readBoundedResponseJson(
        tokenRes,
        MAX_OAUTH_RESPONSE_BYTES,
      );
      const parsedTokenJson = parseRecord(rawTokenJson);
      if (parsedTokenJson === null) {
        throw new Error("OAuth provider returned a non-object token response.");
      }
      return parsedTokenJson;
    },
  );

  const accessToken =
    typeof tokenJson["access_token"] === "string" ? tokenJson["access_token"] : "";
  if (accessToken.length === 0) {
    throw new Error("OAuth provider returned no access token.");
  }

  return safeFetch(
    userInfoUrl,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
      timeoutMs: 8_000,
      fetchImpl,
    },
    async (infoRes): Promise<ExternalIdentity> => {
      if (!infoRes.ok) {
        throw new Error(`OAuth profile fetch failed (${infoRes.status}).`);
      }
      const rawProfileJson: unknown = await readBoundedResponseJson(
        infoRes,
        MAX_OAUTH_RESPONSE_BYTES,
      );
      const profileJson = parseRecord(rawProfileJson);
      if (profileJson === null) {
        throw new Error("OAuth provider returned a non-object profile response.");
      }
      return provider.mapProfile(profileJson);
    },
  );
}
