import { decryptWithAad } from "../../crypto.js";
import type { AppEnv } from "../../env.js";

export const THIRTY_DAYS_MS = 30 * 86_400_000;
export const FIFTEEN_DAYS_MS = 15 * 86_400_000;
export const TWENTY_FOUR_HOURS_MS = 86_400_000;

export interface ResolvedAiCreds {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly source: "hosted" | "byok_saved" | "byok_session";
  readonly preferredModel: string;
}

/**
 * Resolves the active AI provider credentials in precedence order:
 * session header BYOK -> saved encrypted BYOK -> hosted Worker key.
 */
export async function resolveAiCredentials(
  db: D1Database,
  env: AppEnv,
  userId: string,
  sessionApiKey: string | null,
  nowMs: number,
): Promise<ResolvedAiCreds | null> {
  const hostedBase = (env.HOSTED_AI_BASE_URL ?? "https://api.sarvam.ai/v2").trim();
  if (sessionApiKey !== null && sessionApiKey.length > 0) {
    return {
      baseUrl: hostedBase,
      apiKey: sessionApiKey,
      source: "byok_session",
      preferredModel: "sarvam-105b",
    };
  }
  if (env.CREDENTIAL_ENCRYPTION_KEY !== undefined && env.CREDENTIAL_ENCRYPTION_KEY.length > 0) {
    const saved = await db
      .prepare(
        `SELECT ciphertext, iv, preferred_model
         FROM byok_credentials
         WHERE user_id = ?1 AND expires_at > ?2`,
      )
      .bind(userId, nowMs)
      .first<{ ciphertext: string; iv: string; preferred_model: string | null }>();
    if (saved !== null) {
      try {
        const apiKey = await decryptWithAad(
          { ciphertext: saved.ciphertext, iv: saved.iv },
          env.CREDENTIAL_ENCRYPTION_KEY,
          userId,
        );
        return {
          baseUrl: hostedBase,
          apiKey,
          source: "byok_saved",
          preferredModel: saved.preferred_model ?? "sarvam-105b",
        };
      } catch {
        // Fall through to hosted key if decryption key rotated.
      }
    }
  }
  if (env.SARVAM_API_KEY !== undefined && env.SARVAM_API_KEY.length > 0) {
    return {
      baseUrl: hostedBase,
      apiKey: env.SARVAM_API_KEY,
      source: "hosted",
      preferredModel: "sarvam-105b",
    };
  }
  return null;
}
