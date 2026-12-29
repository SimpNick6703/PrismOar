export type ReasoningEffort = "default" | "low" | "medium" | "high" | "max";

export interface ReasoningEffortOption {
  readonly value: ReasoningEffort;
  readonly label: string;
}

const GLM_53_MODEL_RE = /(?:^|[/:_-])glm[-_]?5\.3(?=$|[/:_.-])/i;
const DEFAULT_MAX_TOKENS = 4_096;
const GLM_53_MAX_TOKENS = 16_384;
const MIN_OUTPUT_TOKENS = 512;

export const GLM_53_EFFORT_OPTIONS: readonly ReasoningEffortOption[] = [
  { value: "default", label: "Effort: Default (Max)" },
  { value: "low", label: "Effort: Low" },
  { value: "high", label: "Effort: High" },
  { value: "max", label: "Effort: Max" },
];

export const STANDARD_EFFORT_OPTIONS: readonly ReasoningEffortOption[] = [
  { value: "default", label: "Effort: Default" },
  { value: "low", label: "Effort: Low" },
  { value: "medium", label: "Effort: Medium" },
  { value: "high", label: "Effort: High" },
];

/**
 * Returns true when `modelId` identifies a GLM 5.3 family model.
 */
export function isGlm53Model(modelId: string): boolean {
  return GLM_53_MODEL_RE.test(modelId.trim());
}

/**
 * Returns the supported reasoning-effort selector options for the given model.
 * GLM 5.3 supports low, high, and max (upstream default: max).
 */
export function getReasoningEffortOptions(modelId: string): readonly ReasoningEffortOption[] {
  return isGlm53Model(modelId) ? GLM_53_EFFORT_OPTIONS : STANDARD_EFFORT_OPTIONS;
}

/**
 * Validates and normalizes an unknown reasoning-effort value for `modelId`,
 * falling back to `"default"` when omitted or unsupported by the model.
 */
export function normalizeReasoningEffortForModel(
  modelId: string,
  value: unknown,
): ReasoningEffort {
  if (typeof value !== "string") {
    return "default";
  }
  const lower = value.trim().toLowerCase();
  const options = getReasoningEffortOptions(modelId);
  const match = options.find((opt) => opt.value === lower);
  return match !== undefined ? match.value : "default";
}

/**
 * Resolves a safe default `max_tokens` output budget for the active model.
 * GLM 5.3 shares `max_tokens` between internal reasoning tokens and final output,
 * so it receives 16384 instead of Sarvam's 2048 default; Sarvam 105B and unknown
 * models receive 4096 to stay within plan output caps.
 */
export function resolveDefaultMaxTokens(modelId: string, contextLength?: number): number {
  const target = isGlm53Model(modelId) ? GLM_53_MAX_TOKENS : DEFAULT_MAX_TOKENS;
  if (contextLength !== undefined && Number.isFinite(contextLength) && contextLength >= 1024) {
    return Math.max(MIN_OUTPUT_TOKENS, Math.min(target, Math.floor(contextLength / 2)));
  }
  return target;
}

/**
 * Returns true when `finishReason` indicates generation stopped because of
 * an output token ceiling (`length`, `tokens`, or `max_tokens`).
 */
export function isTokenLimitFinishReason(reason: string | undefined): boolean {
  if (reason === undefined) {
    return false;
  }
  const lower = reason.trim().toLowerCase();
  return lower === "length" || lower === "tokens" || lower === "max_tokens";
}
