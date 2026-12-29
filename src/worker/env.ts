/**
 * Runtime bindings and optional configuration keys passed to the Worker.
 * Secrets are never hardcoded; values resolve from Cloudflare Worker env/secrets.
 *
 * Example:
 * ```ts
 * const origin = env?.APP_ORIGIN ?? "";
 * ```
 */
export interface AppEnv {
  readonly ASSETS?: Fetcher;
  readonly DB?: D1Database;
  readonly ARTIFACTS?: Artifacts;
  readonly APP_ORIGIN?: string;
  readonly ENVIRONMENT?: string;
  readonly CORS_ALLOWED_ORIGINS?: string;
  readonly CREDENTIAL_ENCRYPTION_KEY?: string;
  readonly CREDENTIAL_KEY_VERSION?: string;
  readonly API_AUTH_SECRET?: string;
  readonly INITIAL_ADMIN_IDENTITIES?: string;
  readonly OAUTH_DISCORD_ENABLED?: string;
  readonly OAUTH_DISCORD_CLIENT_ID?: string;
  readonly OAUTH_DISCORD_CLIENT_SECRET?: string;
  readonly OAUTH_DISCORD_REDIRECT_URI?: string;
  readonly OAUTH_GITHUB_ENABLED?: string;
  readonly OAUTH_GITHUB_CLIENT_ID?: string;
  readonly OAUTH_GITHUB_CLIENT_SECRET?: string;
  readonly OAUTH_GITHUB_REDIRECT_URI?: string;
  readonly SARVAM_API_KEY?: string;
  readonly HOSTED_AI_BASE_URL?: string;
  readonly DOC_AI_BASE_URL?: string;
  readonly PRISM_BASE_URL?: string;
  readonly TTS_BASE_URL?: string;
  readonly MODERATION_API_KEY?: string;
  readonly MODERATION_BASE_URL?: string;
  readonly MODERATION_MODEL_NAME?: string;
  readonly MODERATION_FAIL_MODE?: string;
  readonly POSTGRES_SYNC_AUTH_TOKEN?: string;
}
