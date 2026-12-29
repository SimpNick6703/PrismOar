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

export const MAP_NODE_WIDTH = 220;
export const MAP_NODE_HEIGHT = 56;
export const MAP_NODE_HALF_W = MAP_NODE_WIDTH / 2;
export const MAP_NODE_HALF_H = MAP_NODE_HEIGHT / 2;
export const MAP_NODE_LINE_HEIGHT = 13;
export const MAP_NODE_MAX_CHARS = 28;
export const MAP_NODE_MAX_LINES = 4;

export interface NodeBoxSize {
  readonly width: number;
  readonly height: number;
  readonly lines: readonly string[];
}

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
  maxCharsPerLine = MAP_NODE_MAX_CHARS,
  maxLines = MAP_NODE_MAX_LINES,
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

/**
 * Computes a dynamic node box height that fits all wrapped lines of the node's
 * full label plus its kind/status caption without truncating typical titles.
 */
export function computeNodeBox(node: Pick<LearningNode, "label" | "fullLabel">): NodeBoxSize {
  const displayLabel = node.fullLabel ?? node.label;
  const wrapped = wrapNodeLabel(displayLabel, MAP_NODE_MAX_CHARS, MAP_NODE_MAX_LINES);
  const extraLines = Math.max(0, wrapped.lines.length - 1);
  const height = Math.max(MAP_NODE_HEIGHT, 44 + extraLines * MAP_NODE_LINE_HEIGHT + 12);
  return {
    width: MAP_NODE_WIDTH,
    height,
    lines: wrapped.lines,
  };
}

export interface MapLayoutResult {
  readonly nodeCoords: ReadonlyMap<string, { readonly x: number; readonly y: number }>;
  readonly nodeHeights?: ReadonlyMap<string, number>;
  readonly canvasW: number;
  readonly canvasH: number;
}

export function computeMapLayout(
  learningMap: LearningMapModel,
  orientation: Orientation,
): MapLayoutResult {
  const coords = new Map<string, { readonly x: number; readonly y: number }>();
  const nodeHeights = new Map<string, number>();
  let maxDepth = 0;
  let minLane = 0;
  let maxLane = 0;
  let maxNodeH = MAP_NODE_HEIGHT;
  for (const node of learningMap.nodes) {
    if (node.depth > maxDepth) maxDepth = node.depth;
    if (node.lane < minLane) minLane = node.lane;
    if (node.lane > maxLane) maxLane = node.lane;
    const box = computeNodeBox(node);
    nodeHeights.set(node.id, box.height);
    if (box.height > maxNodeH) {
      maxNodeH = box.height;
    }
  }

  const extraH = Math.max(0, maxNodeH - MAP_NODE_HEIGHT);
  const hasEdgeLabels = learningMap.edges.some((e) => e.label !== undefined && e.label.length > 0);
  const depthStep =
    orientation === "LR"
      ? hasEdgeLabels
        ? 410
        : 280
      : (hasEdgeLabels ? 168 : 132) + extraH;
  const laneStep =
    orientation === "LR"
      ? (hasEdgeLabels ? 148 : 112) + extraH
      : hasEdgeLabels
        ? 300
        : 260;
  const laneSpan = Math.max(0, maxLane - minLane);
  const midLane = (minLane + maxLane) / 2;

  const canvasW =
    orientation === "LR"
      ? Math.max(820, (maxDepth + 1) * depthStep + 60)
      : Math.max(320, laneSpan * laneStep + MAP_NODE_WIDTH + 100);
  const canvasH =
    orientation === "LR"
      ? Math.max(260, laneSpan * laneStep + 188 + extraH)
      : Math.max(420, (maxDepth + 1) * depthStep + 84 + extraH);

  for (const node of learningMap.nodes) {
    if (orientation === "LR") {
      coords.set(node.id, {
        x: 138 + node.depth * depthStep,
        y: canvasH / 2 + (node.lane - midLane) * laneStep,
      });
    } else {
      coords.set(node.id, {
        x: canvasW / 2 + (node.lane - midLane) * laneStep,
        y: 78 + node.depth * depthStep,
      });
    }
  }

  return { nodeCoords: coords, nodeHeights, canvasW, canvasH };
}
