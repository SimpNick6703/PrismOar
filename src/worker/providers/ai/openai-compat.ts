import { asNonEmptyString, parseRecord } from "../../../shared/runtime-guards.js";
import { readBoundedResponseJson, safeFetch } from "../../outbound-fetch.js";
import { assertSafeHttpsUrl } from "../../security.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_STREAM_TIMEOUT_MS = 60_000;
const MAX_MODELS_RESPONSE_BYTES = 64 * 1024;
const MAX_COMPLETION_RESPONSE_BYTES = 512 * 1024;
const MAX_SSE_STREAM_BYTES = 2 * 1024 * 1024;
const MAX_SSE_LINE_CHARS = 64 * 1024;
const MAX_SSE_CONTENT_CHARS = 512 * 1024;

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
    const pricingPrompt = asNumber(pricingRec?.["prompt"]);
    const pricingCompletion = asNumber(pricingRec?.["completion"]);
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
      status: asNonEmptyString(rec["status"]),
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

/**
 * Parses a non-streaming OpenAI-compatible chat completion JSON payload.
 */
function parseChatCompletionResponse(
  raw: unknown,
  fallbackModel: string,
): ChatCompletionResult {
  const root = parseRecord(raw);
  const choices = Array.isArray(root?.["choices"]) ? root["choices"] : [];
  const firstChoice = parseRecord(choices[0]);
  const message = parseRecord(firstChoice?.["message"]);
  const content = typeof message?.["content"] === "string" ? message["content"] : "";
  const finishReason = asNonEmptyString(firstChoice?.["finish_reason"]) ?? "stop";
  const usageRec = parseRecord(root?.["usage"]);
  const promptTokens = asNumber(usageRec?.["prompt_tokens"]) ?? 0;
  const completionTokens = asNumber(usageRec?.["completion_tokens"]) ?? 0;
  const totalTokens = asNumber(usageRec?.["total_tokens"]) ?? promptTokens + completionTokens;

  return {
    model: asNonEmptyString(root?.["model"]) ?? fallbackModel,
    content,
    finishReason,
    usage: {
      promptTokens,
      completionTokens,
      totalTokens,
    },
  };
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
      signal: config.signal,
      fetchImpl,
    },
    async (response): Promise<ChatCompletionResult> => {
      if (!response.ok) {
        throw new Error(`Chat completion failed with status ${response.status}.`);
      }

      const raw: unknown = await readBoundedResponseJson(response, MAX_COMPLETION_RESPONSE_BYTES);
      return parseChatCompletionResponse(raw, input.model);
    },
  );
}

/**
 * Executes a streaming Server-Sent Events chat completion against an
 * OpenAI-compatible `/chat/completions` endpoint, invoking `onDelta` for every
 * non-empty text chunk as it arrives. Handles CRLF frames, split UTF-8 chunks,
 * `choices: []` final usage packets, and `data: [DONE]`.
 *
 * Example:
 * ```ts
 * const reply = await streamChatCompletion(cfg, { model: "sarvam-105b", messages }, (chunk) => {
 *   emit("delta", { text: chunk });
 * });
 * ```
 */
export async function streamChatCompletion(
  config: OpenAiCompatConfig,
  input: ChatCompletionInput,
  onDelta: (delta: string) => void | Promise<void>,
  fetchImpl: typeof fetch = fetch,
): Promise<ChatCompletionResult> {
  const endpoint = buildEndpointUrl(config.baseUrl, "/chat/completions");
  const bodyPayload: Record<string, unknown> = {
    model: input.model,
    messages: normalizeChatMessages(input.messages),
    stream: true,
    stream_options: { include_usage: true },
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
        Accept: "text/event-stream",
      },
      body: JSON.stringify(bodyPayload),
      timeoutMs: config.timeoutMs ?? DEFAULT_STREAM_TIMEOUT_MS,
      signal: config.signal,
      fetchImpl,
    },
    async (response): Promise<ChatCompletionResult> => {
      if (!response.ok) {
        throw new Error(`Chat completion failed with status ${response.status}.`);
      }

      const contentType = (response.headers.get("Content-Type") ?? "").toLowerCase();
      if (contentType.includes("application/json")) {
        const raw: unknown = await readBoundedResponseJson(response, MAX_COMPLETION_RESPONSE_BYTES);
        const result = parseChatCompletionResponse(raw, input.model);
        if (result.content.length > 0) {
          await onDelta(result.content);
        }
        return result;
      }

      const stream = response.body;
      if (stream === null) {
        return {
          model: input.model,
          content: "",
          finishReason: "stop",
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        };
      }

      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let content = "";
      let model = input.model;
      let finishReason = "stop";
      let promptTokens = 0;
      let completionTokens = 0;
      let totalTokens = 0;
      let totalBytes = 0;
      let sawDone = false;
      let reachedEof = false;

      const processLine = async (rawLine: string): Promise<void> => {
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (line.length > MAX_SSE_LINE_CHARS) {
          throw new Error(`SSE line exceeds the ${MAX_SSE_LINE_CHARS}-character limit.`);
        }
        if (line.length === 0 || line.startsWith(":") || !line.startsWith("data:")) {
          return;
        }
        const payload = line.slice(5).trim();
        if (payload.length === 0) {
          return;
        }
        if (payload === "[DONE]") {
          sawDone = true;
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(payload) as unknown;
        } catch {
          return;
        }
        const root = parseRecord(parsed);
        if (root === null) {
          return;
        }
        const chunkModel = asNonEmptyString(root["model"]);
        if (chunkModel !== undefined) {
          model = chunkModel;
        }
        const choices = Array.isArray(root["choices"]) ? root["choices"] : [];
        if (choices.length > 0) {
          const firstChoice = parseRecord(choices[0]);
          const delta = parseRecord(firstChoice?.["delta"]);
          const deltaText = typeof delta?.["content"] === "string" ? delta["content"] : "";
          if (deltaText.length > 0) {
            if (content.length + deltaText.length > MAX_SSE_CONTENT_CHARS) {
              throw new Error(`SSE content exceeds the ${MAX_SSE_CONTENT_CHARS}-character limit.`);
            }
            content += deltaText;
            await onDelta(deltaText);
          }
          const reason = asNonEmptyString(firstChoice?.["finish_reason"]);
          if (reason !== undefined) {
            finishReason = reason;
          }
        }
        const usageRec = parseRecord(root["usage"]);
        if (usageRec !== null) {
          promptTokens = asNumber(usageRec["prompt_tokens"]) ?? promptTokens;
          completionTokens = asNumber(usageRec["completion_tokens"]) ?? completionTokens;
          totalTokens =
            asNumber(usageRec["total_tokens"]) ?? promptTokens + completionTokens;
        }
      };

      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            reachedEof = true;
            break;
          }
          if (value === undefined || value.byteLength === 0) {
            continue;
          }
          totalBytes += value.byteLength;
          if (totalBytes > MAX_SSE_STREAM_BYTES) {
            throw new Error(`SSE stream exceeds the ${MAX_SSE_STREAM_BYTES}-byte limit.`);
          }
          buffer += decoder.decode(value, { stream: true });
          let cursor = 0;
          let newlineIdx = buffer.indexOf("\n", cursor);
          while (newlineIdx !== -1) {
            const lineLen =
              newlineIdx > cursor && buffer.charCodeAt(newlineIdx - 1) === 13
                ? newlineIdx - cursor - 1
                : newlineIdx - cursor;
            if (lineLen > MAX_SSE_LINE_CHARS) {
              throw new Error(`SSE line exceeds the ${MAX_SSE_LINE_CHARS}-character limit.`);
            }
            const line = buffer.slice(cursor, newlineIdx);
            cursor = newlineIdx + 1;
            await processLine(line);
            if (sawDone) {
              return {
                model,
                content,
                finishReason,
                usage: {
                  promptTokens,
                  completionTokens,
                  totalTokens: totalTokens || promptTokens + completionTokens,
                },
              };
            }
            newlineIdx = buffer.indexOf("\n", cursor);
          }
          if (cursor > 0) {
            buffer = buffer.slice(cursor);
          }
          if (buffer.length > MAX_SSE_LINE_CHARS) {
            throw new Error(`SSE line exceeds the ${MAX_SSE_LINE_CHARS}-character limit.`);
          }
        }
        buffer += decoder.decode();
        if (buffer.length > 0) {
          let cursor = 0;
          while (cursor < buffer.length) {
            const newlineIdx = buffer.indexOf("\n", cursor);
            const end = newlineIdx === -1 ? buffer.length : newlineIdx;
            const tailLine = buffer.slice(cursor, end);
            cursor = newlineIdx === -1 ? buffer.length : newlineIdx + 1;
            await processLine(tailLine);
            if (sawDone) {
              break;
            }
          }
        }
      } finally {
        if (!reachedEof) {
          try {
            await reader.cancel();
          } catch {
            // Ignore cancellation errors on already-closed or synthetic streams.
          }
        }
        reader.releaseLock();
      }

      return {
        model,
        content,
        finishReason,
        usage: {
          promptTokens,
          completionTokens,
          totalTokens: totalTokens || promptTokens + completionTokens,
        },
      };
    },
  );
}
