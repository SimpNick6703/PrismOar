export interface ExternalIdentity {
  readonly provider: string;
  readonly providerUserId: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
}

export interface OAuthProviderConfig {
  readonly id: string;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
  readonly userInfoUrl: string;
  readonly scopes: readonly string[];
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;
  readonly usePkce: boolean;
}

export interface AuthProviderPublicInfo {
  readonly id: string;
  readonly displayName: string;
  readonly iconKey: string;
}

export interface AuthProvider {
  readonly id: string;
  readonly displayName: string;
  readonly iconKey: string;
  readonly defaultAuthorizeUrl: string;
  readonly defaultTokenUrl: string;
  readonly defaultUserInfoUrl: string;
  readonly defaultScopes: readonly string[];
  readonly requiresUserAgent?: boolean;
  mapProfile(raw: Readonly<Record<string, unknown>>): ExternalIdentity;
}
