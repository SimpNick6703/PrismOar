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
  readonly APP_ORIGIN?: string;
  readonly ENVIRONMENT?: string;
  readonly CORS_ALLOWED_ORIGINS?: string;
  readonly CREDENTIAL_ENCRYPTION_KEY?: string;
  readonly CREDENTIAL_KEY_VERSION?: string;
  readonly API_AUTH_SECRET?: string;
  readonly SARVAM_API_KEY?: string;
}
