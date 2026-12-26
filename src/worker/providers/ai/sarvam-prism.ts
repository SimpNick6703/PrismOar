import { buildEndpointUrl } from "./openai-compat.js";

const DEFAULT_USER_AGENT = "PrismOar/1.0";
const DEFAULT_TIMEOUT_MS = 10_000;

export interface PrismConfig {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly timeoutMs?: number | undefined;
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

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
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
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": DEFAULT_USER_AGENT,
    },
    body: JSON.stringify({
      input: request.input,
      candidates: request.candidates,
      ...(request.context !== undefined ? { context: request.context } : {}),
    }),
    redirect: "manual",
    signal: AbortSignal.timeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Prism decision request failed with status ${response.status}.`);
  }

  const raw: unknown = await response.json();
  const root = asRecord(raw);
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
}
