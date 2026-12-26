import type { CartridgeBundle } from "../../../shared/cartridge-schema.js";
import type { LearningMap, LearningNode } from "../../../shared/learning-map.js";

export interface WorkspaceViewProps {
  readonly starters: readonly CartridgeBundle[];
  readonly activeBundle: CartridgeBundle;
  readonly onSelectBundle: (bundle: CartridgeBundle) => void;
  readonly signedIn?: boolean;
  readonly initialThreadId?: string | null;
  readonly pendingTopic?: string | null;
  readonly onClearLaunchState?: () => void;
}

export type Orientation = "LR" | "TD";

export interface ThreadSummary {
  readonly id: string;
  readonly title: string;
  readonly mode: string;
  readonly lastActivityAt: number;
}

export const LAST_MODEL_STORAGE_KEY = "prismoar.lastModel";
export const SHOW_PROVISIONED_STORAGE_KEY = "prismoar.showProvisionedModels";

export interface ModelItem {
  readonly id: string;
  readonly displayName?: string | undefined;
  readonly contextLength?: number | undefined;
}

export interface CreditsSummary {
  readonly percentUsed: number;
  readonly byokSaved: boolean;
}

export interface LocalMessage {
  readonly id: string;
  readonly role: "user" | "system" | "assistant";
  readonly text: string;
  readonly createdAtMs: number;
}

export interface MapLayoutResult {
  readonly nodeCoords: ReadonlyMap<string, { readonly x: number; readonly y: number }>;
  readonly canvasW: number;
  readonly canvasH: number;
}

/**
 * Returns the CSS variable stroke color for a learning map node.
 */
export function nodeStroke(kind: LearningNode["kind"], status: LearningNode["status"]): string {
  if (kind === "goal") return "var(--sage)";
  if (kind === "detour") return "var(--amber)";
  if (kind === "branch") return "var(--teal)";
  if (status === "active") return "var(--amber)";
  if (kind === "start" || status === "covered") return "var(--accent)";
  return "var(--border-strong)";
}

/**
 * Computes LR or TD node coordinates and SVG canvas dimensions from (depth, lane).
 */
export function computeMapLayout(
  learningMap: LearningMap,
  orientation: Orientation,
): MapLayoutResult {
  const coords = new Map<string, { readonly x: number; readonly y: number }>();
  let maxDepth = 0;
  let minLane = 0;
  let maxLane = 0;
  for (const node of learningMap.nodes) {
    if (node.depth > maxDepth) maxDepth = node.depth;
    if (node.lane < minLane) minLane = node.lane;
    if (node.lane > maxLane) maxLane = node.lane;
  }

  const depthStep = orientation === "LR" ? 190 : 108;
  const laneStep = orientation === "LR" ? 86 : 168;
  const laneSpan = Math.max(1, maxLane - minLane);

  for (const node of learningMap.nodes) {
    if (orientation === "LR") {
      coords.set(node.id, {
        x: 110 + node.depth * depthStep,
        y: 80 + (node.lane - minLane) * laneStep,
      });
    } else {
      coords.set(node.id, {
        x: 115 + (node.lane - minLane) * laneStep,
        y: 62 + node.depth * depthStep,
      });
    }
  }

  const canvasW =
    orientation === "LR"
      ? Math.max(680, (maxDepth + 1) * depthStep + 60)
      : Math.max(460, laneSpan * laneStep + 230);
  const canvasH =
    orientation === "LR"
      ? Math.max(260, laneSpan * laneStep + 160)
      : Math.max(380, (maxDepth + 1) * depthStep + 70);

  return { nodeCoords: coords, canvasW, canvasH };
}
