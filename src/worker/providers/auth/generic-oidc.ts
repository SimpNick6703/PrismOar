import type { AuthProvider, ExternalIdentity } from "./provider.js";

export interface GenericOidcOptions {
  readonly id: string;
  readonly displayName: string;
  readonly iconKey?: string;
  readonly defaultAuthorizeUrl?: string;
  readonly defaultTokenUrl?: string;
  readonly defaultUserInfoUrl?: string;
  readonly defaultScopes?: readonly string[];
  readonly idPath: string;
  readonly namePath: string;
  readonly avatarPath?: string;
}

function readPath(raw: Readonly<Record<string, unknown>>, path: string): string | null {
  let current: unknown = raw;
  for (const part of path.split(".")) {
    if (current === null || typeof current !== "object") {
      return null;
    }
    current = (current as Record<string, unknown>)[part];
  }
  if (typeof current === "string" && current.length > 0) {
    return current;
  }
  if (typeof current === "number" && Number.isFinite(current)) {
    return String(current);
  }
  return null;
}

/**
 * Builds a plug-and-play generic OAuth2/OIDC AuthProvider from dot-path mappings.
 *
 * Example:
 * ```ts
 * const oidc = createGenericOidcProvider({
 *   id: "corp-oidc",
 *   displayName: "Corp SSO",
 *   idPath: "sub",
 *   namePath: "name",
 * });
 * ```
 */
export function createGenericOidcProvider(options: GenericOidcOptions): AuthProvider {
  return {
    id: options.id,
    displayName: options.displayName,
    iconKey: options.iconKey ?? "key",
    defaultAuthorizeUrl: options.defaultAuthorizeUrl ?? "",
    defaultTokenUrl: options.defaultTokenUrl ?? "",
    defaultUserInfoUrl: options.defaultUserInfoUrl ?? "",
    defaultScopes: options.defaultScopes ?? ["openid", "profile"],
    mapProfile(raw: Readonly<Record<string, unknown>>): ExternalIdentity {
      const providerUserId = readPath(raw, options.idPath);
      if (providerUserId === null) {
        throw new Error(`OIDC profile is missing required field "${options.idPath}".`);
      }
      const displayName = readPath(raw, options.namePath) ?? providerUserId;
      const avatarUrl =
        options.avatarPath !== undefined ? readPath(raw, options.avatarPath) : null;
      return {
        provider: options.id,
        providerUserId,
        displayName,
        avatarUrl,
      };
    },
  };
}
