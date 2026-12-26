import { assertSafeHttpsUrl } from "../../security.js";
import type {
  AuthProvider,
  AuthProviderPublicInfo,
  OAuthProviderConfig,
} from "./provider.js";

export type { OAuthProviderConfig };

export interface AuthRegistry {
  get(id: string): AuthProvider | undefined;
  listEnabled(enabledIds: readonly string[]): readonly AuthProviderPublicInfo[];
}

export interface AuthorizationUrlParams {
  readonly appOrigin: string;
  readonly state: string;
  readonly codeChallenge?: string;
}

/**
 * Creates a registry of configured AuthProvider plugins.
 *
 * Example:
 * ```ts
 * const registry = createAuthRegistry([discordAuthProvider, githubAuthProvider]);
 * ```
 */
export function createAuthRegistry(providers: readonly AuthProvider[]): AuthRegistry {
  const byId = new Map<string, AuthProvider>();
  for (const provider of providers) {
    byId.set(provider.id, provider);
  }
  return {
    get(id: string): AuthProvider | undefined {
      return byId.get(id);
    },
    listEnabled(enabledIds: readonly string[]): readonly AuthProviderPublicInfo[] {
      const allowed = new Set<string>(enabledIds);
      const out: AuthProviderPublicInfo[] = [];
      for (const provider of byId.values()) {
        if (allowed.has(provider.id)) {
          out.push({
            id: provider.id,
            displayName: provider.displayName,
            iconKey: provider.iconKey,
          });
        }
      }
      return out;
    },
  };
}

/**
 * Builds a validated OAuth2 authorization URL and enforces that redirectUri
 * matches the configured APP_ORIGIN to prevent open redirects.
 *
 * Example:
 * ```ts
 * const url = buildAuthorizationUrl(config, { appOrigin, state, codeChallenge });
 * ```
 */
export function buildAuthorizationUrl(
  config: OAuthProviderConfig,
  params: AuthorizationUrlParams,
): string {
  const authorizeUrl = assertSafeHttpsUrl(config.authorizeUrl);
  const redirectUrl = assertSafeHttpsUrl(config.redirectUri);
  const expectedOrigin = new URL(params.appOrigin).origin;

  if (redirectUrl.origin !== expectedOrigin) {
    throw new Error("OAuth redirectUri origin must match APP_ORIGIN.");
  }

  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", config.clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUrl.toString());
  authorizeUrl.searchParams.set("scope", config.scopes.join(" "));
  authorizeUrl.searchParams.set("state", params.state);

  if (config.usePkce && params.codeChallenge !== undefined && params.codeChallenge.length > 0) {
    authorizeUrl.searchParams.set("code_challenge", params.codeChallenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
  }

  return authorizeUrl.toString();
}
