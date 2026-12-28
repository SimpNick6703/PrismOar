import type { LearningMap as LearningMapModel, LearningNode } from "../../../shared/learning-map.js";

export type Orientation = "LR" | "TD";

export function nodeStroke(kind: LearningNode["kind"], status: LearningNode["status"]): string {
  if (kind === "goal") return "var(--sage)";
  if (kind === "detour") return "var(--amber)";
  if (kind === "branch") return "var(--teal)";
  if (status === "active") return "var(--amber)";
  if (kind === "start" || status === "covered") return "var(--accent)";
  return "var(--border-control)";
}

export const MAP_NODE_WIDTH = 168;
export const MAP_NODE_HEIGHT = 56;
export const MAP_NODE_HALF_W = MAP_NODE_WIDTH / 2;
export const MAP_NODE_HALF_H = MAP_NODE_HEIGHT / 2;

export interface WrappedNodeLabel {
  readonly lines: readonly string[];
  readonly truncated: boolean;
}

function truncateLine(text: string, maxChars: number): string {
  const trimmed = text.trimEnd();
  if (maxChars <= 3) {
    return trimmed.slice(0, maxChars);
  }
  const budget = maxChars - 3;
  const prefix = trimmed.length > budget ? trimmed.slice(0, budget).trimEnd() : trimmed;
  return `${prefix}...`;
}

/**
 * Wraps a learning-map node label into at most `maxLines` lines along word
 * boundaries, only appending an ellipsis if the label exceeds capacity.
 */
export function wrapNodeLabel(
  label: string,
  maxCharsPerLine = 20,
  maxLines = 2,
): WrappedNodeLabel {
  const safeMaxChars = Math.max(1, Math.floor(maxCharsPerLine));
  const safeMaxLines = Math.max(1, Math.floor(maxLines));
  const clean = label.trim().replace(/\s+/g, " ");
  if (clean.length <= safeMaxChars) {
    return { lines: [clean], truncated: false };
  }

  const words = clean.split(" ");
  const lines: string[] = [];
  let current = "";
  let truncated = false;

  const pushWordAcrossLines = (word: string): boolean => {
    let remaining = word;
    while (remaining.length > safeMaxChars) {
      if (lines.length === safeMaxLines - 1) {
        current = remaining;
        return true;
      }
      if (safeMaxChars === 1) {
        lines.push(remaining.slice(0, 1));
        remaining = remaining.slice(1);
      } else {
        lines.push(`${remaining.slice(0, safeMaxChars - 1)}-`);
        remaining = remaining.slice(safeMaxChars - 1);
      }
    }
    current = remaining;
    return false;
  };

  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? "";
    const candidate = current.length === 0 ? word : `${current} ${word}`;
    if (candidate.length <= safeMaxChars) {
      current = candidate;
      continue;
    }

    if (current.length > 0) {
      lines.push(current);
      current = "";
      if (lines.length === safeMaxLines) {
        truncated = true;
        break;
      }
    }

    if (word.length <= safeMaxChars) {
      current = word;
    } else if (pushWordAcrossLines(word)) {
      truncated = true;
      break;
    }
  }

  if (current.length > 0) {
    if (lines.length < safeMaxLines) {
      if (current.length > safeMaxChars || truncated) {
        lines.push(truncateLine(current, safeMaxChars));
        truncated = true;
      } else {
        lines.push(current);
      }
    } else {
      truncated = true;
    }
  } else if (truncated && lines.length > 0) {
    const lastIdx = lines.length - 1;
    const last = lines[lastIdx] ?? "";
    lines[lastIdx] = truncateLine(last, safeMaxChars);
  }

  return { lines, truncated };
}

export interface MapLayoutResult {
  readonly nodeCoords: ReadonlyMap<string, { readonly x: number; readonly y: number }>;
  readonly canvasW: number;
  readonly canvasH: number;
}

export function computeMapLayout(
  learningMap: LearningMapModel,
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

  const hasEdgeLabels = learningMap.edges.some((e) => e.label !== undefined && e.label.length > 0);
  const depthStep = orientation === "LR" ? (hasEdgeLabels ? 376 : 230) : hasEdgeLabels ? 156 : 118;
  const laneStep = orientation === "LR" ? (hasEdgeLabels ? 132 : 100) : hasEdgeLabels ? 270 : 210;
  const laneSpan = Math.max(1, maxLane - minLane);

  for (const node of learningMap.nodes) {
    if (orientation === "LR") {
      coords.set(node.id, {
        x: 118 + node.depth * depthStep,
        y: 86 + (node.lane - minLane) * laneStep,
      });
    } else {
      coords.set(node.id, {
        x: 145 + (node.lane - minLane) * laneStep,
        y: 66 + node.depth * depthStep,
      });
    }
  }

  const canvasW =
    orientation === "LR"
      ? Math.max(760, (maxDepth + 1) * depthStep + 40)
      : Math.max(520, laneSpan * laneStep + 290);
  const canvasH =
    orientation === "LR"
      ? Math.max(240, laneSpan * laneStep + 168)
      : Math.max(380, (maxDepth + 1) * depthStep + 64);

  return { nodeCoords: coords, canvasW, canvasH };
}
