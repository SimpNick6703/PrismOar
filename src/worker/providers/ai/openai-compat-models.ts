import { asNonEmptyString, parseRecord } from "../../../shared/runtime-guards.js";
import { readBoundedResponseJson, safeFetch } from "../../outbound-fetch.js";
import { buildEndpointUrl } from "./endpoint-url.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_MODELS_RESPONSE_BYTES = 64 * 1024;

export interface OpenAiCompatConfig {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface ModelPricing {
  readonly prompt?: number | undefined;
  readonly completion?: number | undefined;
}

export interface ModelMetadata {
  readonly id: string;
  readonly displayName?: string | undefined;
  readonly type?: string | undefined;
  readonly access?: string | undefined;
  readonly accessLabel?: string | undefined;
  readonly contextLength?: number | undefined;
  readonly pricing?: ModelPricing | undefined;
  readonly reasoning: boolean;
  readonly supportsTools: boolean;
  readonly supportsImageInput: boolean;
  readonly supportsAudioInput: boolean;
  readonly endpoints: readonly string[];
  readonly status?: string | undefined;
  readonly whitelisted?: boolean | undefined;
}

const NON_CHAT_MODEL_RE =
  /(?:^|[-_/.:])(?:prism|embed|embedding|embeddings|rerank|tts|stt|bulbul|saaras|moderation|whisper|clef|dall-e|dalle|imagen|flux|stable-diffusion|midjourney|image)(?=$|[-_/.:\d])/i;

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Parses an OpenAI-compatible /models payload into typed ModelMetadata entries.
 */
export function parseModelsResponse(payload: unknown): ModelMetadata[] {
  const root = parseRecord(payload);
  const rawList = Array.isArray(root?.["data"])
    ? (root["data"] as unknown[])
    : Array.isArray(payload)
      ? payload
      : [];

  const result: ModelMetadata[] = [];
  for (const item of rawList) {
    const rec = parseRecord(item);
    const id = asNonEmptyString(rec?.["id"]);
    if (rec === null || id === undefined) {
      continue;
    }
    const pricingRec = parseRecord(rec["pricing"]);
    const pricingPrompt = asFiniteNumber(pricingRec?.["prompt"]);
    const pricingCompletion = asFiniteNumber(pricingRec?.["completion"]);
    const endpointsRaw = Array.isArray(rec["endpoints"]) ? rec["endpoints"] : [];
    const endpoints = endpointsRaw
      .map((entry) => asNonEmptyString(entry))
      .filter((entry): entry is string => entry !== undefined);

    result.push({
      id,
      displayName: asNonEmptyString(rec["display_name"]) ?? asNonEmptyString(rec["name"]),
      type: asNonEmptyString(rec["type"]),
      access: asNonEmptyString(rec["access"]),
      accessLabel: asNonEmptyString(rec["access_label"]),
      contextLength: asFiniteNumber(rec["context_length"]),
      pricing:
        pricingPrompt !== undefined || pricingCompletion !== undefined
          ? { prompt: pricingPrompt, completion: pricingCompletion }
          : undefined,
      reasoning: rec["reasoning"] === true,
      supportsTools: rec["supports_tools"] === true,
      supportsImageInput: rec["supports_image_input"] === true,
      supportsAudioInput: rec["supports_audio_input"] === true,
      endpoints,
      status: asNonEmptyString(rec["status"]),
      whitelisted: typeof rec["whitelisted"] === "boolean" ? rec["whitelisted"] : undefined,
    });
  }
  return result;
}

/**
 * Filters a parsed /models list down to chat/completion-capable models only.
 * Excludes decision routers (e.g. sarvam-prism, clef), embeddings, image, audio, and moderation models.
 */
export function filterChatModels(
  models: readonly ModelMetadata[],
  includeProvisioned = false,
): ModelMetadata[] {
  return models.filter((model) => {
    if (model.type !== undefined && model.type.toLowerCase() !== "chat") {
      return false;
    }
    if (NON_CHAT_MODEL_RE.test(model.id)) {
      return false;
    }
    if (
      model.endpoints.length > 0 &&
      !model.endpoints.some((ep) => ep.toLowerCase().includes("chat/completions"))
    ) {
      return false;
    }
    const isProvisioned = model.access?.toLowerCase() === "provisioned";
    if (isProvisioned) {
      if (!includeProvisioned) {
        return false;
      }
    } else if (model.whitelisted === false) {
      return false;
    }
    return true;
  });
}

/**
 * Fetches available models from an OpenAI-compatible /models endpoint.
 */
export async function fetchModels(
  config: OpenAiCompatConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<ModelMetadata[]> {
  const endpoint = buildEndpointUrl(config.baseUrl, "/models");
  return safeFetch(
    endpoint,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        Accept: "application/json",
      },
      timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      signal: config.signal,
      fetchImpl,
    },
    async (response): Promise<ModelMetadata[]> => {
      if (!response.ok) {
        throw new Error(`Models request failed with status ${response.status}.`);
      }
      const payload: unknown = await readBoundedResponseJson(response, MAX_MODELS_RESPONSE_BYTES);
      return parseModelsResponse(payload);
    },
  );
}
