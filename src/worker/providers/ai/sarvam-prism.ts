import {
  parseFiniteNumber,
  parseRecord,
  parseString,
} from "../../../shared/runtime-guards.js";
import { readBoundedResponseJson, safeFetch } from "../../outbound-fetch.js";
import { assertSafeHttpsUrl } from "../../security.js";
import { buildEndpointUrl } from "./openai-compat.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_PRISM_TURN_TIMEOUT_MS = 4_000;
const MAX_PRISM_RESPONSE_BYTES = 64 * 1024;
const MAX_PROB_MAP_ENTRIES = 16;
export const DEFAULT_PRISM_MODEL = "sarvam-prism";

export type PrismTurnRoute = "on_topic" | "detour" | "clarify";

export interface PrismTurnDecision {
  readonly model: string;
  readonly route: PrismTurnRoute;
  readonly confidence: number;
  readonly probabilities: Readonly<Record<string, number>>;
  readonly offTopicProb: number;
}

export interface PrismTurnClassifyResult extends PrismTurnDecision {
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
  };
}

export interface PrismTurnClassifyInput {
  readonly topicTitle: string;
  readonly activeNodeContext: string;
  readonly message: string;
  readonly model?: string | undefined;
}

export interface PrismConfig {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface DecisionRequest {
  readonly input: string;
  readonly candidates: readonly string[];
  readonly context?: string | undefined;
}

export interface DecisionResult {
  readonly route: string;
  readonly confidence: number;
  readonly reasoning?: string | undefined;
}

/**
 * Resolves the Sarvam Decisions API `/v2/systemone` URL regardless of whether
 * `baseUrl` already ends with `/v2`.
 */
export function buildPrismSystemOneUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  const safeBase = assertSafeHttpsUrl(trimmed);
  const cleanPathname = safeBase.pathname.replace(/\/+$/, "");
  const path = cleanPathname.endsWith("/v2") ? "/systemone" : "/v2/systemone";
  return buildEndpointUrl(trimmed, path);
}

function clampProb(value: number): number {
  return Math.max(0, Math.min(1, Number(value.toFixed(4))));
}

function parseProbMap(value: unknown): Readonly<Record<string, number>> {
  const rec = parseRecord(value);
  if (rec === null) return {};
  const out: Record<string, number> = {};
  let count = 0;
  for (const [k, v] of Object.entries(rec)) {
    if (count >= MAX_PROB_MAP_ENTRIES) {
      break;
    }
    const num = parseFiniteNumber(v);
    if (num !== null) {
      out[k] = clampProb(num);
      count += 1;
    }
  }
  return out;
}

function parsePrismRoute(value: string | null): PrismTurnRoute | null {
  if (value === "on_topic" || value === "detour" || value === "clarify") {
    return value;
  }
  return null;
}

/**
 * Evaluates a learner turn against Sarvam Prism (`POST /v2/systemone`) using
 * typed `choice` and `noul` questions and returns calibrated probabilities.
 *
 * Example:
 * ```ts
 * const decision = await classifyTurnWithPrism(cfg, {
 *   topicTitle: "Tokens Explained",
 *   activeNodeContext: "checkpoint: Subword tokenization",
 *   message: "Why does Python cold start happen?",
 * });
 * ```
 */
export async function classifyTurnWithPrism(
  config: PrismConfig,
  input: PrismTurnClassifyInput,
  fetchImpl: typeof fetch = fetch,
): Promise<PrismTurnClassifyResult> {
  const endpoint = buildPrismSystemOneUrl(config.baseUrl);
  const model = input.model?.trim() || config.model?.trim() || DEFAULT_PRISM_MODEL;
  const state = [
    `Topic: ${input.topicTitle.slice(0, 160)}`,
    `Active node: ${input.activeNodeContext.slice(0, 200)}`,
    `Learner message: ${input.message.slice(0, 1200)}`,
  ].join("\n");

  return safeFetch(
    endpoint,
    {
      method: "POST",
      headers: {
        "api-subscription-key": config.apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        model,
        state,
        questions: {
          route: {
            type: "choice",
            instructions:
              "Classify how the learner message relates to the active learning topic.",
            criteria: {
              on_topic: "Directly advances, explores, or asks about the current topic",
              detour: "Unrelated tangent or off-topic digression from the current topic",
              clarify: "Asks for simplification, example, or clarification of the current step",
            },
          },
          off_topic: {
            type: "noul",
            instructions: "Is this learner message unrelated to the active learning topic?",
          },
        },
      }),
      timeoutMs: config.timeoutMs ?? DEFAULT_PRISM_TURN_TIMEOUT_MS,
      signal: config.signal,
      fetchImpl,
    },
    async (response): Promise<PrismTurnClassifyResult> => {
      if (!response.ok) {
        throw new Error(`Prism systemone request failed with status ${response.status}.`);
      }
      const raw = await readBoundedResponseJson(response, MAX_PRISM_RESPONSE_BYTES);
      const root = parseRecord(raw);
      const answers = parseRecord(root?.["answers"]);
      const routeAns = parseRecord(answers?.["route"]);
      const offTopicAns = parseRecord(answers?.["off_topic"]);
      const route = parsePrismRoute(
        parseString(routeAns?.["choice"]) ?? parseString(routeAns?.["top_option"]),
      );
      if (route === null) {
        throw new Error("Prism systemone response missing valid route choice.");
      }

      const probabilities = parseProbMap(routeAns?.["probabilities"]);
      const rawConfidence =
        parseFiniteNumber(routeAns?.["confidence"]) ?? probabilities[route] ?? 0;
      const rawOffTopic =
        parseFiniteNumber(offTopicAns?.["noul"]) ??
        parseProbMap(offTopicAns?.["probabilities"])["yes"] ??
        (route === "detour" ? rawConfidence : 0);

      const usageRec = parseRecord(root?.["usage"]);
      const inputTokens = Math.max(0, Math.round(parseFiniteNumber(usageRec?.["input_tokens"]) ?? 0));
      const outputTokens = Math.max(
        0,
        Math.round(parseFiniteNumber(usageRec?.["output_tokens"]) ?? 0),
      );

      return {
        model: parseString(root?.["model"]) ?? model,
        route,
        confidence: clampProb(rawConfidence),
        probabilities,
        offTopicProb: clampProb(rawOffTopic),
        usage: { inputTokens, outputTokens },
      };
    },
  );
}

/**
 * Calls the Sarvam Prism /systemone decision router endpoint and validates the response shape.
 *
 * Example:
 * ```ts
 * const decision = await routeDecision(cfg, { input: "debug 500", candidates: ["diagnose", "quest"] });
 * ```
 */
export async function routeDecision(
  config: PrismConfig,
  request: DecisionRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<DecisionResult> {
  const endpoint = buildEndpointUrl(config.baseUrl, "/systemone");
  return safeFetch(
    endpoint,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        input: request.input,
        candidates: request.candidates,
        ...(request.context !== undefined ? { context: request.context } : {}),
      }),
      timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      signal: config.signal,
      fetchImpl,
    },
    async (response): Promise<DecisionResult> => {
      if (!response.ok) {
        throw new Error(`Prism decision request failed with status ${response.status}.`);
      }

      const raw = await readBoundedResponseJson(response, MAX_PRISM_RESPONSE_BYTES);
      const root = parseRecord(raw);
      const routeValue = root?.["route"] ?? root?.["decision"] ?? root?.["label"];
      if (typeof routeValue !== "string" || routeValue.trim().length === 0) {
        throw new Error("Prism decision response missing route string.");
      }
      const confidenceValue = root?.["confidence"] ?? root?.["score"];
      const confidence =
        typeof confidenceValue === "number" && Number.isFinite(confidenceValue)
          ? Math.max(0, Math.min(1, confidenceValue))
          : 0;
      const reasoning = typeof root?.["reasoning"] === "string" ? root["reasoning"] : undefined;

      return {
        route: routeValue,
        confidence,
        reasoning,
      };
    },
  );
}
