import type { LearningModeId } from "../cartridge-schema.js";

const VALID_LEARNING_MODE_IDS: ReadonlySet<string> = new Set<LearningModeId>([
  "diagnose",
  "guided_chat",
  "quest",
]);

/**
 * Type guard verifying whether a raw string matches a registered learning mode identifier.
 */
export function isValidLearningMode(value: string): value is LearningModeId {
  return VALID_LEARNING_MODE_IDS.has(value);
}

/**
 * Normalizes a raw learning mode string to a valid registered LearningModeId.
 */
export function normalizeLearningMode(
  value: string,
  fallback: LearningModeId = "guided_chat",
): LearningModeId {
  return isValidLearningMode(value) ? value : fallback;
}
