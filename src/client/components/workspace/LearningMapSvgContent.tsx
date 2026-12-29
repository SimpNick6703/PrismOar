import { memo, type ReactElement } from "react";
import type {
  LearningMap as LearningMapModel,
  LearningNode,
} from "../../../shared/learning-map.js";
import {
  computeNodeBox,
  MAP_NODE_HALF_W,
  MAP_NODE_LINE_HEIGHT,
  MAP_NODE_WIDTH,
  nodeStroke,
  type Orientation,
} from "./parsers-map-layout.js";

export interface LearningMapSvgContentProps {
  readonly learningMap: LearningMapModel;
  readonly nodeCoords: ReadonlyMap<string, { readonly x: number; readonly y: number }>;
  readonly orientation: Orientation;
  readonly selectedNodeId: string;
  readonly onSelectNode: (nodeId: string) => void;
}

const EDGE_LABEL_MAX_CHARS = 18;
const EDGE_LABEL_MAX_LINES = 2;
const EDGE_LABEL_CHAR_WIDTH = 5.4;
const EDGE_PILL_PAD_X = 6;
const EDGE_PILL_LINE_HEIGHT = 11;
const EDGE_PILL_PAD_Y = 3;
const EDGE_PILL_MIN_WIDTH = 42;

export interface EdgeLabelPillGeometry {
  readonly lines: readonly string[];
  readonly width: number;
  readonly height: number;
}

export interface EdgeLabelOffset {
  readonly dx: number;
  readonly dy: number;
}

export function statusTagForNode(node: Pick<LearningNode, "kind" | "status">): string {
  if (node.kind === "detour") return "[detour]";
  if (node.status === "covered") return "[done]";
  if (node.status === "active") return "[active]";
  return "[next]";
}

/**
 * Formats the accessible name for an interactive learning-map node using its
 * full untruncated label, kind, status, and optional brief summary.
 */
export function describeMapNode(
  node: Pick<LearningNode, "label" | "kind"> &
    Partial<Pick<LearningNode, "fullLabel" | "summary" | "status">>,
): string {
  const full = node.fullLabel ?? node.label;
  const tag = node.status !== undefined ? ` ${statusTagForNode({ kind: node.kind, status: node.status })}` : "";
  const base = `${full}, ${node.kind}${tag}`;
  return node.summary !== undefined && node.summary.length > 0 ? `${base}: ${node.summary}` : base;
}

/**
 * Wraps an edge label longer than `maxCharsPerLine` into at most `maxLines`
 * lines along word boundaries, cleanly splitting long unspaced tokens.
 */
export function wrapEdgeLabel(
  label: string,
  maxCharsPerLine = EDGE_LABEL_MAX_CHARS,
  maxLines = EDGE_LABEL_MAX_LINES,
): readonly string[] {
  const clean = label.trim().replace(/\s+/g, " ");
  if (clean.length === 0) {
    return [];
  }
  if (clean.length <= maxCharsPerLine) {
    return [clean];
  }

  const words = clean.split(" ");
  const lines: string[] = [];
  let current = "";
  let truncated = false;

  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? "";
    const candidate = current.length === 0 ? word : `${current} ${word}`;
    if (candidate.length <= maxCharsPerLine) {
      current = candidate;
      continue;
    }

    if (current.length > 0) {
      lines.push(current);
      if (lines.length === maxLines) {
        truncated = true;
        break;
      }
      if (word.length <= maxCharsPerLine) {
        current = word;
      } else {
        let rest = word;
        while (rest.length > maxCharsPerLine && lines.length < maxLines - 1) {
          lines.push(rest.slice(0, maxCharsPerLine));
          rest = rest.slice(maxCharsPerLine);
        }
        current = rest;
      }
    } else {
      let rest = word;
      while (rest.length > maxCharsPerLine && lines.length < maxLines - 1) {
        lines.push(rest.slice(0, maxCharsPerLine));
        rest = rest.slice(maxCharsPerLine);
      }
      current = rest;
    }
  }

  if (!truncated && current.length > 0) {
    if (lines.length < maxLines) {
      if (current.length > maxCharsPerLine) {
        lines.push(`${current.slice(0, Math.max(1, maxCharsPerLine - 3)).trimEnd()}...`);
      } else {
        lines.push(current);
      }
    } else {
      truncated = true;
    }
  }

  if (truncated && lines.length > 0) {
    const lastIdx = lines.length - 1;
    const last = lines[lastIdx] ?? "";
    lines[lastIdx] =
      last.length > maxCharsPerLine - 3
        ? `${last.slice(0, Math.max(1, maxCharsPerLine - 3)).trimEnd()}...`
        : `${last.trimEnd()}...`;
  }

  return lines;
}

/**
 * Computes rounded pill bounds for a wrapped edge label using monospace
 * character width estimates plus 6px horizontal padding on each side.
 */
export function computeEdgeLabelPill(label: string): EdgeLabelPillGeometry {
  const lines = wrapEdgeLabel(label);
  const longest = lines.reduce((max, line) => Math.max(max, line.length), 0);
  const width = Math.max(
    EDGE_PILL_MIN_WIDTH,
    Math.ceil(longest * EDGE_LABEL_CHAR_WIDTH + EDGE_PILL_PAD_X * 2),
  );
  const lineCount = Math.max(1, lines.length);
  const height = lineCount * EDGE_PILL_LINE_HEIGHT + EDGE_PILL_PAD_Y * 2;
  return { lines, width, height };
}

/**
 * Computes an outward perpendicular offset so sibling TD branches shift away
 * from the center axis and LR branches clear adjacent node borders.
 */
export function computeEdgeLabelOffset(
  from: { readonly x: number; readonly y: number },
  to: { readonly x: number; readonly y: number },
  orientation: Orientation,
  isSideEdge: boolean,
  centerAxis?: number,
): EdgeLabelOffset {
  if (isSideEdge) {
    return { dx: 0, dy: 0 };
  }
  if (orientation === "LR") {
    const midY = (from.y + to.y) / 2;
    const axis = centerAxis ?? from.y;
    if (midY < axis - 0.5) return { dx: 0, dy: -14 };
    if (midY > axis + 0.5) return { dx: 0, dy: 14 };
    return { dx: 0, dy: 0 };
  }
  const midX = (from.x + to.x) / 2;
  const axis = centerAxis ?? from.x;
  if (midX < axis - 0.5) return { dx: -16, dy: 0 };
  if (midX > axis + 0.5) return { dx: 16, dy: 0 };
  return { dx: 0, dy: 0 };
}

export const LearningMapSvgContent = memo(function LearningMapSvgContent({
  learningMap,
  nodeCoords,
  orientation,
  selectedNodeId,
  onSelectNode,
}: LearningMapSvgContentProps): ReactElement {
  const nodeById = new Map(learningMap.nodes.map((node) => [node.id, node]));
  let minAxis = Number.POSITIVE_INFINITY;
  let maxAxis = Number.NEGATIVE_INFINITY;
  for (const pos of nodeCoords.values()) {
    const value = orientation === "LR" ? pos.y : pos.x;
    if (value < minAxis) minAxis = value;
    if (value > maxAxis) maxAxis = value;
  }
  const centerAxis =
    Number.isFinite(minAxis) && Number.isFinite(maxAxis) ? (minAxis + maxAxis) / 2 : undefined;

  return (
    <>
      {learningMap.edges.map((edge) => {
        const from = nodeCoords.get(edge.src);
        const to = nodeCoords.get(edge.dst);
        if (from === undefined || to === undefined) {
          return null;
        }
        const srcNode = nodeById.get(edge.src);
        const dstNode = nodeById.get(edge.dst);
        const isDotted = edge.style === "dotted";
        const isSideEdge =
          dstNode?.kind === "detour" ||
          (srcNode !== undefined && dstNode !== undefined && srcNode.depth === dstNode.depth);
        const useHorizontalPorts = orientation === "LR" ? !isSideEdge : isSideEdge;

        let x1: number;
        let y1: number;
        let x2: number;
        let y2: number;
        let d: string;

        const srcHalfH = srcNode !== undefined ? computeNodeBox(srcNode).height / 2 : 28;
        const dstHalfH = dstNode !== undefined ? computeNodeBox(dstNode).height / 2 : 28;
        if (useHorizontalPorts) {
          const goingRight = to.x >= from.x;
          x1 = goingRight ? from.x + MAP_NODE_HALF_W : from.x - MAP_NODE_HALF_W;
          y1 = from.y;
          x2 = goingRight ? to.x - MAP_NODE_HALF_W : to.x + MAP_NODE_HALF_W;
          y2 = to.y;
          const cx = (x1 + x2) / 2;
          d = `M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`;
        } else {
          const goingDown = to.y >= from.y;
          x1 = from.x;
          y1 = goingDown ? from.y + srcHalfH : from.y - srcHalfH;
          x2 = to.x;
          y2 = goingDown ? to.y - dstHalfH : to.y + dstHalfH;
          const cy = (y1 + y2) / 2;
          d = `M ${x1} ${y1} C ${x1} ${cy}, ${x2} ${cy}, ${x2} ${y2}`;
        }

        const midX = (x1 + x2) / 2;
        const midY = (y1 + y2) / 2;
        const offset = computeEdgeLabelOffset(from, to, orientation, isSideEdge, centerAxis);
        const pillX = midX + offset.dx;
        const pillY = midY + offset.dy;
        const labelText = edge.label ?? "";
        const pill = labelText.length > 0 ? computeEdgeLabelPill(labelText) : null;
        const firstLineY =
          pill !== null && pill.lines.length > 1
            ? pillY - ((pill.lines.length - 1) * EDGE_PILL_LINE_HEIGHT) / 2 + 3
            : pillY + 3;

        return (
          <g key={edge.id}>
            <path
              d={d}
              fill="none"
              stroke={isDotted ? "var(--amber)" : "var(--accent)"}
              strokeWidth={isDotted ? 1.7 : 2.1}
              strokeDasharray={isDotted ? "5 5" : undefined}
              markerEnd="url(#map-arrow)"
            />
            {pill !== null && pill.lines.length > 0 && (
              <g className="ws-edge-label-group" pointerEvents="none">
                <rect
                  className="ws-edge-label-pill"
                  x={pillX - pill.width / 2}
                  y={pillY - pill.height / 2}
                  width={pill.width}
                  height={pill.height}
                  rx={4}
                />
                <text
                  x={pillX}
                  y={firstLineY}
                  textAnchor="middle"
                  fill="var(--text-muted)"
                  fontSize="8.8"
                  fontFamily="monospace"
                >
                  {pill.lines.map((line, idx) => (
                    <tspan
                      key={`${edge.id}-ln-${idx}`}
                      x={pillX}
                      dy={idx === 0 ? 0 : EDGE_PILL_LINE_HEIGHT}
                    >
                      {line}
                    </tspan>
                  ))}
                </text>
              </g>
            )}
          </g>
        );
      })}

      {learningMap.nodes.map((node) => {
        const pos = nodeCoords.get(node.id);
        if (pos === undefined) {
          return null;
        }
        const selected = node.id === selectedNodeId;
        const box = computeNodeBox(node);
        const halfH = box.height / 2;
        const totalTextH = box.lines.length * MAP_NODE_LINE_HEIGHT;
        const firstLineY = pos.y - totalTextH / 2 + 2;
        const captionY = pos.y + halfH - 9;
        const fullTitle = node.fullLabel ?? node.label;
        const statusTag = statusTagForNode(node);
        return (
          <g key={node.id} data-map-node="true" className="ws-map-node">
            <title>
              {node.summary !== undefined && node.summary.length > 0
                ? `${fullTitle} — ${node.summary}`
                : fullTitle}
            </title>
            <rect
              role="button"
              tabIndex={0}
              aria-pressed={selected}
              aria-label={describeMapNode(node)}
              onClick={() => onSelectNode(node.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelectNode(node.id);
                }
              }}
              x={pos.x - MAP_NODE_HALF_W}
              y={pos.y - halfH}
              width={MAP_NODE_WIDTH}
              height={box.height}
              rx={node.kind === "start" || node.kind === "goal" ? halfH : 10}
              fill={
                node.kind === "goal"
                  ? "var(--add-soft)"
                  : node.kind === "detour"
                    ? "var(--change-soft)"
                    : selected
                      ? "var(--accent-soft)"
                      : "var(--bg-inset)"
              }
              stroke={nodeStroke(node.kind, node.status)}
              strokeWidth={selected ? 2.4 : 1.5}
            />
            <text
              aria-hidden="true"
              x={pos.x}
              y={firstLineY}
              textAnchor="middle"
              fill="var(--text)"
              fontSize="10.5"
              fontWeight="600"
            >
              {box.lines.map((line, idx) => (
                <tspan
                  key={`${node.id}-ln-${idx}`}
                  x={pos.x}
                  dy={idx === 0 ? 0 : MAP_NODE_LINE_HEIGHT}
                >
                  {line}
                </tspan>
              ))}
            </text>
            <text
              aria-hidden="true"
              x={pos.x}
              y={captionY}
              textAnchor="middle"
              fill="var(--text-muted)"
              fontSize="8.5"
              fontFamily="monospace"
            >
              {statusTag} {node.kind}
            </text>
          </g>
        );
      })}
    </>
  );
});
