import { safeFetch } from "../../outbound-fetch.js";
import { buildEndpointUrl } from "./openai-compat.js";

const DEFAULT_TIMEOUT_MS = 15_000;

const ALLOWED_AUDIO_CONTENT_TYPES = new Set<string>([
  "audio/mpeg",
  "audio/wav",
  "audio/x-wav",
  "audio/ogg",
  "audio/flac",
  "audio/mp4",
  "audio/webm",
]);

export interface BulbulConfig {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly timeoutMs?: number | undefined;
}

export interface SpeechRequest {
  readonly text: string;
  readonly voice?: string | undefined;
  readonly language?: string | undefined;
  readonly model?: string | undefined;
}

export interface SpeechResponse {
  readonly bytes: ArrayBuffer;
  readonly contentType: string;
  readonly headers: Readonly<Record<string, string>>;
}

/**
 * Synthesizes speech via Bulbul TTS with strict audio Content-Type allow-listing.
 *
 * Example:
 * ```ts
 * const audio = await synthesizeSpeech(cfg, { text: "Walk through step one." });
 * ```
 */
export async function synthesizeSpeech(
  config: BulbulConfig,
  request: SpeechRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<SpeechResponse> {
  const endpoint = buildEndpointUrl(config.baseUrl, "/text-to-speech");
  return safeFetch(
    endpoint,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
        Accept: "audio/mpeg, audio/wav, audio/ogg",
      },
      body: JSON.stringify({
        text: request.text,
        ...(request.voice !== undefined ? { voice: request.voice } : {}),
        ...(request.language !== undefined ? { language: request.language } : {}),
        ...(request.model !== undefined ? { model: request.model } : {}),
      }),
      timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      fetchImpl,
    },
    async (response): Promise<SpeechResponse> => {
      if (!response.ok) {
        throw new Error(`TTS request failed with status ${response.status}.`);
      }

      const rawType = (response.headers.get("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      if (!ALLOWED_AUDIO_CONTENT_TYPES.has(rawType)) {
        throw new Error(`Unsupported audio content type: ${rawType || "missing"}`);
      }

      const bytes = await response.arrayBuffer();
      return {
        bytes,
        contentType: rawType,
        headers: {
          "Content-Type": rawType,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store",
        },
      };
    },
  );
}
