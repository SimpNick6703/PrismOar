import { safeFetch } from "../../outbound-fetch.js";
import { assertSafeHttpsUrl } from "../../security.js";

const DEFAULT_TIMEOUT_MS = 15_000;

export interface OpenAiCompatConfig {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly timeoutMs?: number | undefined;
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

export interface ChatMessageInput {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
  readonly thought_signature?: string | undefined;
}

export interface ChatCompletionInput {
  readonly model: string;
  readonly messages: readonly ChatMessageInput[];
  readonly temperature?: number | undefined;
  readonly maxTokens?: number | undefined;
  readonly reasoningEffort?: "low" | "medium" | "high" | undefined;
}

export interface ChatUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
}

export interface ChatCompletionResult {
  readonly model: string;
  readonly content: string;
  readonly finishReason: string;
  readonly usage: ChatUsage;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Joins a validated HTTPS base URL with a relative API path without forcing /v2.
 *
 * Example:
 * ```ts
 * buildEndpointUrl("https://ai.example.com/", "/models"); // "https://ai.example.com/models"
 * ```
 */
export function buildEndpointUrl(baseUrl: string, path: string): string {
  const safeBase = assertSafeHttpsUrl(baseUrl.trim());
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const baseStr = safeBase.toString().replace(/\/+$/, "");
  return `${baseStr}${normalizedPath}`;
}

/**
 * Parses an OpenAI-compatible /models payload into typed ModelMetadata entries.
 *
 * Example:
 * ```ts
 * const models = parseModelsResponse({ data: [{ id: "sarvam-105b", context_length: 128000 }] });
 * ```
 */
export function parseModelsResponse(payload: unknown): ModelMetadata[] {
  const root = asRecord(payload);
  const rawList = Array.isArray(root?.["data"])
    ? (root["data"] as unknown[])
    : Array.isArray(payload)
      ? payload
      : [];

  const result: ModelMetadata[] = [];
  for (const item of rawList) {
    const rec = asRecord(item);
    const id = asString(rec?.["id"]);
    if (rec === null || id === undefined) {
      continue;
    }
    const pricingRec = asRecord(rec["pricing"]);
    const pricingPrompt = asNumber(pricingRec?.["prompt"]);
    const pricingCompletion = asNumber(pricingRec?.["completion"]);
    const endpointsRaw = Array.isArray(rec["endpoints"]) ? rec["endpoints"] : [];
    const endpoints = endpointsRaw
      .map((entry) => asString(entry))
      .filter((entry): entry is string => entry !== undefined);

    result.push({
      id,
      displayName: asString(rec["display_name"]) ?? asString(rec["name"]),
      type: asString(rec["type"]),
      access: asString(rec["access"]),
      accessLabel: asString(rec["access_label"]),
      contextLength: asNumber(rec["context_length"]),
      pricing:
        pricingPrompt !== undefined || pricingCompletion !== undefined
          ? { prompt: pricingPrompt, completion: pricingCompletion }
          : undefined,
      reasoning: rec["reasoning"] === true,
      supportsTools: rec["supports_tools"] === true,
      supportsImageInput: rec["supports_image_input"] === true,
      supportsAudioInput: rec["supports_audio_input"] === true,
      endpoints,
      status: asString(rec["status"]),
      whitelisted: typeof rec["whitelisted"] === "boolean" ? rec["whitelisted"] : undefined,
    });
  }
  return result;
}

/**
 * Strips provider-specific fields such as thought_signature before outbound requests.
 */
function normalizeChatMessages(
  messages: readonly ChatMessageInput[],
): Array<{ readonly role: "system" | "user" | "assistant"; readonly content: string }> {
  return messages.map((msg) => ({
    role: msg.role,
    content: msg.content,
  }));
}

const NON_CHAT_MODEL_RE =
  /(?:^|[-_/.:])(?:prism|embed|embedding|embeddings|rerank|tts|stt|bulbul|saaras|moderation|whisper|clef|dall-e|dalle|imagen|flux|stable-diffusion|midjourney|image)(?=$|[-_/.:\d])/i;

/**
 * Filters a parsed /models list down to chat/completion-capable models only.
 * Excludes decision routers (e.g. sarvam-prism, clef), embeddings, image, audio, and moderation models.
 *
 * Example:
 * ```ts
 * const chatModels = filterChatModels(await fetchModels(cfg));
 * ```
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
    if (model.endpoints.length > 0 && !model.endpoints.some((ep) => ep.toLowerCase().includes("chat/completions"))) {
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
 *
 * Example:
 * ```ts
 * const models = await fetchModels({ baseUrl: env.HOSTED_AI_BASE_URL, apiKey: env.SARVAM_API_KEY });
 * ```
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
      fetchImpl,
    },
    async (response): Promise<ModelMetadata[]> => {
      if (!response.ok) {
        throw new Error(`Models request failed with status ${response.status}.`);
      }
      const payload: unknown = await response.json();
      return parseModelsResponse(payload);
    },
  );
}

/**
 * Executes a non-streaming chat completion request against an OpenAI-compatible endpoint.
 *
 * Example:
 * ```ts
 * const reply = await createChatCompletion(cfg, { model: "sarvam-105b", messages });
 * ```
 */
export async function createChatCompletion(
  config: OpenAiCompatConfig,
  input: ChatCompletionInput,
  fetchImpl: typeof fetch = fetch,
): Promise<ChatCompletionResult> {
  const endpoint = buildEndpointUrl(config.baseUrl, "/chat/completions");
  const bodyPayload: Record<string, unknown> = {
    model: input.model,
    messages: normalizeChatMessages(input.messages),
  };
  if (input.temperature !== undefined) {
    bodyPayload["temperature"] = input.temperature;
  }
  if (input.maxTokens !== undefined) {
    bodyPayload["max_tokens"] = input.maxTokens;
  }
  if (input.reasoningEffort !== undefined) {
    bodyPayload["reasoning_effort"] = input.reasoningEffort;
  }

  return safeFetch(
    endpoint,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(bodyPayload),
      timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      fetchImpl,
    },
    async (response): Promise<ChatCompletionResult> => {
      if (!response.ok) {
        throw new Error(`Chat completion failed with status ${response.status}.`);
      }

      const raw: unknown = await response.json();
      const root = asRecord(raw);
      const choices = Array.isArray(root?.["choices"]) ? root["choices"] : [];
      const firstChoice = asRecord(choices[0]);
      const message = asRecord(firstChoice?.["message"]);
      const content = typeof message?.["content"] === "string" ? message["content"] : "";
      const finishReason = asString(firstChoice?.["finish_reason"]) ?? "stop";
      const usageRec = asRecord(root?.["usage"]);
      const promptTokens = asNumber(usageRec?.["prompt_tokens"]) ?? 0;
      const completionTokens = asNumber(usageRec?.["completion_tokens"]) ?? 0;
      const totalTokens = asNumber(usageRec?.["total_tokens"]) ?? promptTokens + completionTokens;

      return {
        model: asString(root?.["model"]) ?? input.model,
        content,
        finishReason,
        usage: {
          promptTokens,
          completionTokens,
          totalTokens,
        },
      };
    },
  );
}
