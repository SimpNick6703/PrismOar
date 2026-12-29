import {
  resolveDefaultMaxTokens,
  type ReasoningEffort,
} from "../../../shared/reasoning.js";
import { asNonEmptyString, parseRecord } from "../../../shared/runtime-guards.js";
import { readSseFrames } from "../../../shared/sse-frame-reader.js";
import { readBoundedResponseJson, safeFetch } from "../../outbound-fetch.js";
import { buildEndpointUrl } from "./endpoint-url.js";
import type { OpenAiCompatConfig } from "./openai-compat-models.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_STREAM_TIMEOUT_MS = 60_000;
const MAX_COMPLETION_RESPONSE_BYTES = 512 * 1024;
const MAX_ERROR_BODY_BYTES = 16 * 1024;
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
  readonly contextLength?: number | undefined;
  readonly temperature?: number | undefined;
  readonly maxTokens?: number | undefined;
  readonly reasoningEffort?: Exclude<ReasoningEffort, "default"> | undefined;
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
  omitReasoningEffort = false,
): Record<string, unknown> {
  const maxTokens =
    input.maxTokens !== undefined
      ? input.maxTokens
      : resolveDefaultMaxTokens(input.model, input.contextLength);
  const bodyPayload: Record<string, unknown> = {
    model: input.model,
    messages: normalizeChatMessages(input.messages),
    max_tokens: maxTokens,
    ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
  };
  if (input.temperature !== undefined) {
    bodyPayload["temperature"] = input.temperature;
  }
  if (!omitReasoningEffort && input.reasoningEffort !== undefined) {
    bodyPayload["reasoning_effort"] = input.reasoningEffort;
  }
  return bodyPayload;
}

function sanitizeErrorSnippet(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]")
    .replace(/sk[-_][A-Za-z0-9._-]{8,}/gi, "[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

async function readUpstreamErrorDetail(response: Response): Promise<string> {
  try {
    const raw = await readBoundedResponseJson(response, MAX_ERROR_BODY_BYTES);
    const rec = parseRecord(raw);
    const nested = parseRecord(rec?.["error"]);
    const msg =
      asNonEmptyString(nested?.["message"]) ?? asNonEmptyString(rec?.["message"]);
    return msg !== undefined ? sanitizeErrorSnippet(msg) : "";
  } catch {
    return "";
  }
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

async function executeChatJsonAttempt(
  endpoint: string,
  config: OpenAiCompatConfig,
  bodyPayload: Record<string, unknown>,
  fallbackModel: string,
  fetchImpl: typeof fetch,
): Promise<
  | { readonly ok: true; readonly result: ChatCompletionResult }
  | { readonly ok: false; readonly status: number; readonly detail: string }
> {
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
    async (response) => {
      if (!response.ok) {
        const detail =
          response.status === 400 ? await readUpstreamErrorDetail(response) : "";
        return { ok: false as const, status: response.status, detail };
      }
      const raw: unknown = await readBoundedResponseJson(response, MAX_COMPLETION_RESPONSE_BYTES);
      return { ok: true as const, result: parseChatCompletionResponse(raw, fallbackModel) };
    },
  );
}

/**
 * Executes a non-streaming chat completion request against an OpenAI-compatible endpoint.
 * Retries once without `reasoning_effort` if the upstream rejects the parameter with HTTP 400.
 */
export async function createChatCompletion(
  config: OpenAiCompatConfig,
  input: ChatCompletionInput,
  fetchImpl: typeof fetch = fetch,
): Promise<ChatCompletionResult> {
  const endpoint = buildEndpointUrl(config.baseUrl, "/chat/completions");
  const canRetryWithoutReasoning = input.reasoningEffort !== undefined;

  for (let attempt = 0; attempt < (canRetryWithoutReasoning ? 2 : 1); attempt += 1) {
    const bodyPayload = buildChatRequestBody(input, false, attempt === 1);
    const res = await executeChatJsonAttempt(endpoint, config, bodyPayload, input.model, fetchImpl);
    if (res.ok) {
      return res.result;
    }
    if (
      attempt === 0 &&
      canRetryWithoutReasoning &&
      res.status === 400 &&
      res.detail.toLowerCase().includes("reasoning")
    ) {
      continue;
    }
    throw new Error(
      res.detail.length > 0
        ? `Chat completion failed with status ${res.status}: ${res.detail}`
        : `Chat completion failed with status ${res.status}.`,
    );
  }

  throw new Error("Chat completion failed.");
}

async function consumeChatStreamResponse(
  response: Response,
  fallbackModel: string,
  onDelta: (delta: string) => void | Promise<void>,
): Promise<ChatCompletionResult> {
  const contentType = (response.headers.get("Content-Type") ?? "").toLowerCase();
  if (contentType.includes("application/json")) {
    const raw: unknown = await readBoundedResponseJson(response, MAX_COMPLETION_RESPONSE_BYTES);
    const result = parseChatCompletionResponse(raw, fallbackModel);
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
  let model = fallbackModel;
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
}

/**
 * Executes a streaming Server-Sent Events chat completion against an
 * OpenAI-compatible `/chat/completions` endpoint, invoking `onDelta` for every
 * non-empty text chunk as it arrives. Retries once without `reasoning_effort`
 * if upstream rejects the parameter with HTTP 400. Preserves partial content
 * whenever `finish_reason` is emitted (e.g. `length` or `tokens`).
 */
export async function streamChatCompletion(
  config: OpenAiCompatConfig,
  input: ChatCompletionInput,
  onDelta: (delta: string) => void | Promise<void>,
  fetchImpl: typeof fetch = fetch,
): Promise<ChatCompletionResult> {
  const endpoint = buildEndpointUrl(config.baseUrl, "/chat/completions");
  const canRetryWithoutReasoning = input.reasoningEffort !== undefined;

  for (let attempt = 0; attempt < (canRetryWithoutReasoning ? 2 : 1); attempt += 1) {
    const bodyPayload = buildChatRequestBody(input, true, attempt === 1);
    const outcome = await safeFetch(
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
      async (response) => {
        if (!response.ok) {
          const detail =
            response.status === 400 ? await readUpstreamErrorDetail(response) : "";
          return { ok: false as const, status: response.status, detail };
        }
        const result = await consumeChatStreamResponse(response, input.model, onDelta);
        return { ok: true as const, result };
      },
    );
    if (outcome.ok) {
      return outcome.result;
    }
    if (
      attempt === 0 &&
      canRetryWithoutReasoning &&
      outcome.status === 400 &&
      outcome.detail.toLowerCase().includes("reasoning")
    ) {
      continue;
    }
    throw new Error(
      outcome.detail.length > 0
        ? `Chat completion failed with status ${outcome.status}: ${outcome.detail}`
        : `Chat completion failed with status ${outcome.status}.`,
    );
  }

  throw new Error("Chat completion failed.");
}
