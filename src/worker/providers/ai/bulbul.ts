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

const BASE64_DECODE_TABLE = new Int8Array(128).fill(-1);
{
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (let i = 0; i < alphabet.length; i += 1) {
    BASE64_DECODE_TABLE[alphabet.charCodeAt(i)] = i;
  }
}

interface Uint8ArrayWithFromBase64 {
  fromBase64?: (input: string) => Uint8Array<ArrayBuffer>;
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

/**
 * Decodes RFC 4648 base64 into a Uint8Array using a static lookup table without
 * creating intermediate binary strings via atob.
 */
export function decodeBase64WithLookupTable(raw: string): Uint8Array<ArrayBuffer> {
  const cleaned = /\s/.test(raw) ? raw.replace(/\s+/g, "") : raw;
  const len = cleaned.length;
  if (len === 0) {
    return new Uint8Array(0);
  }
  let padding = 0;
  if (cleaned.endsWith("==")) {
    padding = 2;
  } else if (cleaned.endsWith("=")) {
    padding = 1;
  }
  if (padding > 0 && len % 4 !== 0) {
    throw new Error("TTS response contained invalid base64 audio data.");
  }
  const effectiveLen = len - padding;
  if (effectiveLen === 0 || effectiveLen % 4 === 1) {
    throw new Error("TTS response contained invalid base64 audio data.");
  }
  const outLen = Math.floor((effectiveLen * 3) / 4);
  if (outLen > MAX_TTS_AUDIO_BYTES) {
    throw new Error(`TTS decoded audio exceeds the ${MAX_TTS_AUDIO_BYTES}-byte limit.`);
  }

  const out = new Uint8Array(outLen);
  let outPos = 0;
  let i = 0;
  const fullQuadsEnd = effectiveLen - (effectiveLen % 4);
  while (i < fullQuadsEnd) {
    const c0 = cleaned.charCodeAt(i);
    const c1 = cleaned.charCodeAt(i + 1);
    const c2 = cleaned.charCodeAt(i + 2);
    const c3 = cleaned.charCodeAt(i + 3);
    const v0 = c0 < 128 ? (BASE64_DECODE_TABLE[c0] ?? -1) : -1;
    const v1 = c1 < 128 ? (BASE64_DECODE_TABLE[c1] ?? -1) : -1;
    const v2 = c2 < 128 ? (BASE64_DECODE_TABLE[c2] ?? -1) : -1;
    const v3 = c3 < 128 ? (BASE64_DECODE_TABLE[c3] ?? -1) : -1;
    if ((v0 | v1 | v2 | v3) < 0) {
      throw new Error("TTS response contained invalid base64 audio data.");
    }
    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[outPos] = (triple >>> 16) & 0xff;
    out[outPos + 1] = (triple >>> 8) & 0xff;
    out[outPos + 2] = triple & 0xff;
    outPos += 3;
    i += 4;
  }

  const rem = effectiveLen - i;
  if (rem === 2) {
    const c0 = cleaned.charCodeAt(i);
    const c1 = cleaned.charCodeAt(i + 1);
    const v0 = c0 < 128 ? (BASE64_DECODE_TABLE[c0] ?? -1) : -1;
    const v1 = c1 < 128 ? (BASE64_DECODE_TABLE[c1] ?? -1) : -1;
    if ((v0 | v1) < 0) {
      throw new Error("TTS response contained invalid base64 audio data.");
    }
    out[outPos] = ((v0 << 2) | (v1 >>> 4)) & 0xff;
  } else if (rem === 3) {
    const c0 = cleaned.charCodeAt(i);
    const c1 = cleaned.charCodeAt(i + 1);
    const c2 = cleaned.charCodeAt(i + 2);
    const v0 = c0 < 128 ? (BASE64_DECODE_TABLE[c0] ?? -1) : -1;
    const v1 = c1 < 128 ? (BASE64_DECODE_TABLE[c1] ?? -1) : -1;
    const v2 = c2 < 128 ? (BASE64_DECODE_TABLE[c2] ?? -1) : -1;
    if ((v0 | v1 | v2) < 0) {
      throw new Error("TTS response contained invalid base64 audio data.");
    }
    const pair = (v0 << 12) | (v1 << 6) | v2;
    out[outPos] = (pair >>> 10) & 0xff;
    out[outPos + 1] = (pair >>> 2) & 0xff;
  }
  return out;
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
 * Decodes base64-encoded TTS audio using native Uint8Array.fromBase64 when available
 * (falling back to a lookup-table decoder) and validates MP3, OGG, or 12-byte RIFF....WAVE magic bytes.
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

  const nativeFromBase64 = (Uint8Array as unknown as Uint8ArrayWithFromBase64).fromBase64;
  const out =
    typeof nativeFromBase64 === "function"
      ? nativeFromBase64.call(Uint8Array, cleaned)
      : decodeBase64WithLookupTable(cleaned);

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
