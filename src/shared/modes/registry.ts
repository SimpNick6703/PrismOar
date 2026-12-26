import type { LearningModeId } from "../cartridge-schema.js";
import { diagnoseMode } from "./diagnose.js";
import { guidedChatMode } from "./guided-chat.js";
import { questMode } from "./quest.js";
import type { ModePlugin } from "./types.js";

const MODE_REGISTRY: ReadonlyMap<LearningModeId, ModePlugin> = new Map<LearningModeId, ModePlugin>([
  [diagnoseMode.id, diagnoseMode],
  [guidedChatMode.id, guidedChatMode],
  [questMode.id, questMode],
]);

/**
 * Returns all registered learning mode plugins in display order.
 *
 * Example:
 * ```ts
 * const modes = listModes();
 * ```
 */
export function listModes(): readonly ModePlugin[] {
  return Array.from(MODE_REGISTRY.values());
}

/**
 * Looks up a registered learning mode plugin by its identifier.
 *
 * Example:
 * ```ts
 * const mode = getModePlugin("diagnose");
 * ```
 */
export function getModePlugin(id: LearningModeId): ModePlugin | undefined {
  return MODE_REGISTRY.get(id);
}

/**
 * Returns true when the given string matches a registered learning mode ID.
 *
 * Example:
 * ```ts
 * if (isValidLearningMode(rawMode)) { ... }
 * ```
 */
export function isValidLearningMode(value: string): value is LearningModeId {
  return MODE_REGISTRY.has(value as LearningModeId);
}

/**
 * Returns a valid registered learning mode ID, falling back when unrecognized.
 *
 * Example:
 * ```ts
 * const mode = normalizeLearningMode(rawMode); // defaults to "guided_chat"
 * ```
 */
export function normalizeLearningMode(
  value: string,
  fallback: LearningModeId = "guided_chat",
): LearningModeId {
  return isValidLearningMode(value) ? value : fallback;
}
