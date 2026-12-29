import { parseRecord } from "../../../shared/runtime-guards.js";
import {
  readBoundedResponseBytes,
  readBoundedResponseJson,
  safeFetch,
} from "../../outbound-fetch.js";
import { buildEndpointUrl } from "./openai-compat.js";

export const DEFAULT_TTS_BASE_URL = "https://api.sarvam.ai";
export const DEFAULT_TTS_MODEL = "bulbul:v4-flash";
export const DEFAULT_TTS_LANGUAGE = "en-IN";
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_TTS_AUDIO_BYTES = 2 * 1024 * 1024;
const MAX_TTS_JSON_BYTES = 3 * 1024 * 1024;

const ALLOWED_AUDIO_CONTENT_TYPES = new Set<string>([
  "audio/mpeg",
  "audio/wav",
  "audio/x-wav",
  "audio/ogg",
  "audio/flac",
  "audio/mp4",
  "audio/webm",
]);

interface Uint8ArrayWithFromBase64 {
  fromBase64(input: string): Uint8Array<ArrayBuffer>;
}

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
  readonly pace?: number | undefined;
}

export interface SpeechResponse {
  readonly bytes: ArrayBuffer;
  readonly contentType: string;
  readonly headers: Readonly<Record<string, string>>;
}

function detectAudioMagicContentType(out: Uint8Array): string | null {
  if (
    out.byteLength >= 3 &&
    out[0] === 0x49 &&
    out[1] === 0x44 &&
    out[2] === 0x33
  ) {
    return "audio/mpeg";
  }
  if (
    out.byteLength >= 2 &&
    out[0] === 0xff &&
    ((out[1] ?? 0) & 0xe0) === 0xe0
  ) {
    return "audio/mpeg";
  }
  if (
    out.byteLength >= 4 &&
    out[0] === 0x4f &&
    out[1] === 0x67 &&
    out[2] === 0x67 &&
    out[3] === 0x53
  ) {
    return "audio/ogg";
  }
  if (
    out.byteLength >= 12 &&
    out[0] === 0x52 &&
    out[1] === 0x49 &&
    out[2] === 0x46 &&
    out[3] === 0x46 &&
    out[8] === 0x57 &&
    out[9] === 0x41 &&
    out[10] === 0x56 &&
    out[11] === 0x45
  ) {
    return "audio/wav";
  }
  return null;
}

/**
 * Decodes base64-encoded TTS audio using native Uint8Array.fromBase64
 * and validates MP3, OGG, or 12-byte RIFF....WAVE magic bytes.
 */
export function decodeBase64Audio(
  raw: string,
): { readonly bytes: ArrayBuffer; readonly contentType: string } {
  const cleaned = raw.trim().replace(/^data:audio\/[a-z0-9.+-]+;base64,/i, "");
  if (cleaned.length === 0) {
    throw new Error("TTS response contained empty audio data.");
  }
  const estimatedBytes = Math.floor((cleaned.length * 3) / 4);
  if (estimatedBytes > MAX_TTS_AUDIO_BYTES + 2) {
    throw new Error(`TTS decoded audio exceeds the ${MAX_TTS_AUDIO_BYTES}-byte limit.`);
  }

  let out: Uint8Array<ArrayBuffer>;
  try {
    out = (Uint8Array as unknown as Uint8ArrayWithFromBase64).fromBase64(cleaned);
  } catch {
    throw new Error("TTS response contained invalid base64 audio data.");
  }

  if (out.byteLength > MAX_TTS_AUDIO_BYTES) {
    throw new Error(`TTS decoded audio exceeds the ${MAX_TTS_AUDIO_BYTES}-byte limit.`);
  }

  const contentType = detectAudioMagicContentType(out);
  if (contentType === null) {
    throw new Error("TTS response contained unrecognized audio payload.");
  }
  return { bytes: out.buffer, contentType };
}

/**
 * Synthesizes speech via Sarvam Bulbul TTS (`POST /text-to-speech`).
 * Defaults to `bulbul:v4-flash` (using `language_code`, `enable_preprocessing: true`,
 * and `output_audio_codec: "mp3"`), and supports legacy `bulbul:v3` (`target_language_code`).
 * Prefers direct binary `audio/*` streams and also decodes bounded JSON `{ audios: [base64] }` responses.
 */
export async function synthesizeSpeech(
  config: BulbulConfig,
  request: SpeechRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<SpeechResponse> {
  const endpoint = buildEndpointUrl(config.baseUrl, "/text-to-speech");
  const model = request.model ?? DEFAULT_TTS_MODEL;
  const languageCode = request.language ?? DEFAULT_TTS_LANGUAGE;
  const isV4 = model.startsWith("bulbul:v4");

  const payload: Record<string, string | number | boolean> = {
    text: request.text,
    model,
    enable_preprocessing: true,
    output_audio_codec: "mp3",
  };
  if (isV4) {
    payload["language_code"] = languageCode;
  } else {
    payload["target_language_code"] = languageCode;
  }
  if (request.voice !== undefined) {
    payload["speaker"] = request.voice;
  }
  if (request.pace !== undefined && Number.isFinite(request.pace)) {
    payload["pace"] = Math.max(0.5, Math.min(2.0, request.pace));
  }

  return safeFetch(
    endpoint,
    {
      method: "POST",
      headers: {
        "api-subscription-key": config.apiKey,
        "Content-Type": "application/json",
        Accept: "audio/mpeg, audio/wav, audio/ogg, application/json",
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
        const rawJson = await readBoundedResponseJson(response, MAX_TTS_JSON_BYTES);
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

      const bytes = await readBoundedResponseBytes(response, MAX_TTS_AUDIO_BYTES);
      return {
        bytes: bytes.buffer,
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
