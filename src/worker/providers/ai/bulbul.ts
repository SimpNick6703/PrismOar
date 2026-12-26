import { parseRecord } from "../../../shared/runtime-guards.js";
import { safeFetch } from "../../outbound-fetch.js";
import { buildEndpointUrl } from "./openai-compat.js";

export const DEFAULT_TTS_BASE_URL = "https://api.sarvam.ai";
export const DEFAULT_TTS_MODEL = "bulbul:v3";
export const DEFAULT_TTS_LANGUAGE = "en-IN";
const DEFAULT_TIMEOUT_MS = 20_000;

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

function decodeBase64Audio(raw: string): { readonly bytes: ArrayBuffer; readonly contentType: string } {
  const cleaned = raw.trim().replace(/^data:audio\/[a-z0-9.+-]+;base64,/i, "");
  if (cleaned.length === 0) {
    throw new Error("TTS response contained empty audio data.");
  }
  const binary = atob(cleaned);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  let contentType = "audio/wav";
  if (
    out.byteLength >= 3 &&
    out[0] === 0x49 &&
    out[1] === 0x44 &&
    out[2] === 0x33
  ) {
    contentType = "audio/mpeg";
  } else if (
    out.byteLength >= 2 &&
    out[0] === 0xff &&
    ((out[1] ?? 0) & 0xe0) === 0xe0
  ) {
    contentType = "audio/mpeg";
  } else if (
    out.byteLength >= 4 &&
    out[0] === 0x4f &&
    out[1] === 0x67 &&
    out[2] === 0x67 &&
    out[3] === 0x53
  ) {
    contentType = "audio/ogg";
  }
  return { bytes: out.buffer, contentType };
}

/**
 * Synthesizes speech via Sarvam Bulbul TTS (`POST /text-to-speech`).
 * Sends `api-subscription-key` and `target_language_code`; decodes JSON
 * `{ audios: [base64] }` responses as well as direct binary `audio/*` streams.
 *
 * Example:
 * ```ts
 * const audio = await synthesizeSpeech(cfg, { text: "Walk through step one.", language: "en-IN" });
 * ```
 */
export async function synthesizeSpeech(
  config: BulbulConfig,
  request: SpeechRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<SpeechResponse> {
  const endpoint = buildEndpointUrl(config.baseUrl, "/text-to-speech");
  const payload: Record<string, string> = {
    text: request.text,
    target_language_code: request.language ?? DEFAULT_TTS_LANGUAGE,
    model: request.model ?? DEFAULT_TTS_MODEL,
  };
  if (request.voice !== undefined) {
    payload["speaker"] = request.voice;
  }

  return safeFetch(
    endpoint,
    {
      method: "POST",
      headers: {
        "api-subscription-key": config.apiKey,
        "Content-Type": "application/json",
        Accept: "application/json, audio/wav, audio/mpeg, audio/ogg",
      },
      body: JSON.stringify(payload),
      timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      fetchImpl,
    },
    async (response): Promise<SpeechResponse> => {
      if (!response.ok) {
        throw new Error(`TTS request failed with status ${response.status}.`);
      }

      const rawType = (response.headers.get("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      if (rawType === "application/json") {
        const rawJson: unknown = await response.json();
        const root = parseRecord(rawJson);
        const audios = root?.["audios"];
        const firstAudio = Array.isArray(audios) && typeof audios[0] === "string" ? audios[0] : "";
        if (firstAudio.length === 0) {
          throw new Error("TTS JSON response missing audios[0] string.");
        }
        const decoded = decodeBase64Audio(firstAudio);
        return {
          bytes: decoded.bytes,
          contentType: decoded.contentType,
          headers: {
            "Content-Type": decoded.contentType,
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
          },
        };
      }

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
