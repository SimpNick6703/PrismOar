import { asNonEmptyString, parseRecord } from "../../../shared/runtime-guards.js";
import { readSseFrames } from "../../../shared/sse-frame-reader.js";
import { readBoundedResponseJson, safeFetch } from "../../outbound-fetch.js";
import { buildEndpointUrl } from "./endpoint-url.js";
import type { OpenAiCompatConfig } from "./openai-compat-models.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_STREAM_TIMEOUT_MS = 60_000;
const MAX_COMPLETION_RESPONSE_BYTES = 512 * 1024;
const MAX_SSE_STREAM_BYTES = 2 * 1024 * 1024;
const MAX_SSE_LINE_CHARS = 64 * 1024;
const MAX_SSE_CONTENT_CHARS = 512 * 1024;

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

function clampNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  return Math.max(0, Math.round(value));
}

function parseClampedUsage(
  usageRec: Record<string, unknown> | null,
  previous?: ChatUsage,
): ChatUsage {
  const promptTokens = clampNonNegativeInt(usageRec?.["prompt_tokens"]) ?? previous?.promptTokens ?? 0;
  const completionTokens =
    clampNonNegativeInt(usageRec?.["completion_tokens"]) ?? previous?.completionTokens ?? 0;
  const rawTotal = clampNonNegativeInt(usageRec?.["total_tokens"]);
  const totalTokens =
    rawTotal !== undefined && rawTotal > 0 ? rawTotal : promptTokens + completionTokens;
  return { promptTokens, completionTokens, totalTokens };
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

function buildChatRequestBody(
  input: ChatCompletionInput,
  stream: boolean,
): Record<string, unknown> {
  const bodyPayload: Record<string, unknown> = {
    model: input.model,
    messages: normalizeChatMessages(input.messages),
    ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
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
  return bodyPayload;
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
  const usage = parseClampedUsage(parseRecord(root?.["usage"]));

  return {
    model: asNonEmptyString(root?.["model"]) ?? fallbackModel,
    content,
    finishReason,
    usage,
  };
}

function describeUpstreamSseError(rawData: string): string {
  try {
    const parsed = parseRecord(JSON.parse(rawData) as unknown);
    const nestedError = parseRecord(parsed?.["error"]);
    const msg =
      asNonEmptyString(nestedError?.["message"]) ?? asNonEmptyString(parsed?.["message"]);
    if (msg !== undefined) {
      return `Upstream SSE error: ${msg.slice(0, 160)}`;
    }
  } catch {
    // Non-JSON error payload; fall through to generic message.
  }
  return "Upstream SSE stream emitted an error event.";
}

/**
 * Executes a non-streaming chat completion request against an OpenAI-compatible endpoint.
 */
export async function createChatCompletion(
  config: OpenAiCompatConfig,
  input: ChatCompletionInput,
  fetchImpl: typeof fetch = fetch,
): Promise<ChatCompletionResult> {
  const endpoint = buildEndpointUrl(config.baseUrl, "/chat/completions");
  const bodyPayload = buildChatRequestBody(input, false);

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
 * non-empty text chunk as it arrives. Enforces bounded byte/line/content caps,
 * cancels readers on early exit or error, and rejects error frames or empty streams.
 */
export async function streamChatCompletion(
  config: OpenAiCompatConfig,
  input: ChatCompletionInput,
  onDelta: (delta: string) => void | Promise<void>,
  fetchImpl: typeof fetch = fetch,
): Promise<ChatCompletionResult> {
  const endpoint = buildEndpointUrl(config.baseUrl, "/chat/completions");
  const bodyPayload = buildChatRequestBody(input, true);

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
        throw new Error("Upstream SSE stream ended without content or completion marker.");
      }

      const contentParts: string[] = [];
      let contentLength = 0;
      const batchDeltas: string[] = [];
      let model = input.model;
      let finishReason = "stop";
      let usage: ChatUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
      let sawDone = false;
      let sawFinishReason = false;

      const flushBatchDeltas = (): void | Promise<void> => {
        if (batchDeltas.length === 0) {
          return;
        }
        const combined = batchDeltas.length === 1 ? (batchDeltas[0] ?? "") : batchDeltas.join("");
        batchDeltas.length = 0;
        return onDelta(combined);
      };

      await readSseFrames(
        stream,
        (frame) => {
          if (frame.event.toLowerCase() === "error") {
            throw new Error(describeUpstreamSseError(frame.data));
          }
          const payload = frame.data.trim();
          if (payload.length === 0) {
            return;
          }
          if (payload === "[DONE]") {
            sawDone = true;
            return false;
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
          if (root["error"] !== undefined && root["error"] !== null) {
            throw new Error(describeUpstreamSseError(payload));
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
              if (contentLength + deltaText.length > MAX_SSE_CONTENT_CHARS) {
                throw new Error(
                  `SSE content exceeds the ${MAX_SSE_CONTENT_CHARS}-character limit.`,
                );
              }
              contentLength += deltaText.length;
              contentParts.push(deltaText);
              batchDeltas.push(deltaText);
            }
            const reason = asNonEmptyString(firstChoice?.["finish_reason"]);
            if (reason !== undefined) {
              finishReason = reason;
              sawFinishReason = true;
            }
          }
          const usageRec = parseRecord(root["usage"]);
          if (usageRec !== null) {
            usage = parseClampedUsage(usageRec, usage);
          }
        },
        {
          maxBytes: MAX_SSE_STREAM_BYTES,
          maxLineChars: MAX_SSE_LINE_CHARS,
          maxEventDataChars: MAX_SSE_CONTENT_CHARS,
          onChunkEnd: flushBatchDeltas,
        },
      );

      const content = contentParts.join("");
      if (!sawDone && !sawFinishReason && content.length === 0) {
        throw new Error("Upstream SSE stream ended without content or completion marker.");
      }

      return {
        model,
        content,
        finishReason,
        usage: {
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          totalTokens:
            usage.totalTokens > 0 ? usage.totalTokens : usage.promptTokens + usage.completionTokens,
        },
      };
    },
  );
}
