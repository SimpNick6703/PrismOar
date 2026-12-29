export interface WorkspaceModelItem {
  readonly id: string;
  readonly displayName?: string | undefined;
  readonly contextLength?: number | undefined;
}

export interface PrismDecisionSummary {
  readonly model: string;
  readonly route: "on_topic" | "detour" | "clarify";
  readonly confidence: number;
  readonly offTopicProb: number;
}

export interface WorkspaceMessage {
  readonly id: string;
  readonly role: "user" | "system" | "assistant";
  readonly text: string;
  readonly createdAtMs: number;
  readonly offTopic?: boolean | undefined;
  readonly prismDecision?: PrismDecisionSummary | undefined;
  readonly finishReason?: string | undefined;
}

export interface ModelSelectionResolution {
  readonly selectedModel: string;
  readonly shouldPersist: boolean;
}

export interface ModelsRefreshFailureState {
  readonly models: readonly WorkspaceModelItem[];
  readonly selectedModel: string;
  readonly errorMessage: string;
}

/**
 * Reconciles the currently selected model ID against a freshly loaded model list
 * without performing storage side effects inside React state updaters.
 */
export function resolveSelectedModel(
  currentModel: string,
  availableModels: readonly WorkspaceModelItem[],
): ModelSelectionResolution {
  if (availableModels.length === 0) {
    return { selectedModel: "", shouldPersist: false };
  }
  if (availableModels.some((m) => m.id === currentModel)) {
    return { selectedModel: currentModel, shouldPersist: false };
  }
  const fallback = availableModels[0]?.id ?? "";
  return {
    selectedModel: fallback,
    shouldPersist: fallback.length > 0,
  };
}

/**
 * Produces a clean state reset when /api/models fails so stale model IDs
 * from localStorage are never kept active.
 */
export function resolveModelsRefreshFailure(apiMessage?: string | null): ModelsRefreshFailureState {
  const trimmed = apiMessage?.trim() ?? "";
  return {
    models: [],
    selectedModel: "",
    errorMessage:
      trimmed.length > 0
        ? trimmed
        : "Could not load available models. Check your API configuration and try again.",
  };
}

/**
 * Removes an optimistic user message when its corresponding chat turn fails.
 */
export function rollbackFailedMessage(
  messages: readonly WorkspaceMessage[],
  failedMessageId: string,
): readonly WorkspaceMessage[] {
  return messages.filter((msg) => msg.id !== failedMessageId);
}

/**
 * Formats an unknown caught error into a concise user-facing banner message.
 */
export function formatSubmitError(err: unknown, fallbackMessage: string): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message.trim();
  }
  return fallbackMessage;
}

/**
 * Returns true if the pointer event target belongs to an interactive map node,
 * safely ignoring non-Element targets such as Text nodes or null.
 */
export function isMapNodeTarget(target: EventTarget | null): boolean {
  if (typeof Element === "undefined" || !(target instanceof Element)) {
    return false;
  }
  return target.closest("[data-map-node='true']") !== null;
}

export const MIN_MAP_ZOOM = 0.45;
export const MAX_MAP_ZOOM = 6;

/**
 * Computes the uniform SVG `xMidYMid meet` scale factor mapping SVG user
 * units to rendered CSS pixels inside the map viewport.
 */
export function computeMapBaseScale(
  canvasW: number,
  canvasH: number,
  viewportW: number,
  viewportH: number,
): number {
  if (
    !Number.isFinite(canvasW) ||
    canvasW <= 0 ||
    !Number.isFinite(canvasH) ||
    canvasH <= 0 ||
    !Number.isFinite(viewportW) ||
    viewportW <= 0 ||
    !Number.isFinite(viewportH) ||
    viewportH <= 0
  ) {
    return 1;
  }
  const scale = Math.min(viewportW / canvasW, viewportH / canvasH);
  return scale > 0 ? scale : 1;
}

/**
 * Converts a pointer movement delta in CSS pixels into SVG user-space units
 * so map panning tracks the cursor 1:1 regardless of SVG downscaling.
 */
export function screenDeltaToSvgDelta(deltaCssPx: number, baseScale: number): number {
  if (!Number.isFinite(deltaCssPx)) {
    return 0;
  }
  if (!Number.isFinite(baseScale) || baseScale <= 0) {
    return deltaCssPx;
  }
  return deltaCssPx / baseScale;
}

/**
 * Clamps map canvas zoom level for wheel zoom interactions.
 */
export function clampZoom(currentZoom: number, deltaY: number): number {
  const safeZoom = Number.isFinite(currentZoom) ? currentZoom : 1;
  const factor = deltaY < 0 ? 1.15 : 0.87;
  return Math.max(MIN_MAP_ZOOM, Math.min(MAX_MAP_ZOOM, Number((safeZoom * factor).toFixed(2))));
}
