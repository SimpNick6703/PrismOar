import { memo, useId, type ReactElement } from "react";
import type { LearningMap as LearningMapModel } from "../../../shared/learning-map.js";
import {
  MAP_NODE_HALF_H,
  MAP_NODE_HALF_W,
  MAP_NODE_HEIGHT,
  MAP_NODE_WIDTH,
  nodeStroke,
  wrapNodeLabel,
  type Orientation,
} from "./parsers.js";

export interface LearningMapSvgContentProps {
  readonly learningMap: LearningMapModel;
  readonly nodeCoords: ReadonlyMap<string, { readonly x: number; readonly y: number }>;
  readonly orientation: Orientation;
  readonly selectedNodeId: string;
  readonly onSelectNode: (nodeId: string) => void;
}

const EDGE_PILL_HEIGHT = 17;
const EDGE_LABEL_CHAR_WIDTH = 5.4;

export const LearningMapSvgContent = memo(function LearningMapSvgContent({
  learningMap,
  nodeCoords,
  orientation,
  selectedNodeId,
  onSelectNode,
}: LearningMapSvgContentProps): ReactElement {
  const mapId = useId();
  const nodeById = new Map(learningMap.nodes.map((node) => [node.id, node]));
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
          y1 = goingDown ? from.y + MAP_NODE_HALF_H : from.y - MAP_NODE_HALF_H;
          x2 = to.x;
          y2 = goingDown ? to.y - MAP_NODE_HALF_H : to.y + MAP_NODE_HALF_H;
          const cy = (y1 + y2) / 2;
          d = `M ${x1} ${y1} C ${x1} ${cy}, ${x2} ${cy}, ${x2} ${y2}`;
        }

        const midX = (x1 + x2) / 2;
        const midY = (y1 + y2) / 2;
        const labelOffsetY =
          useHorizontalPorts && !isSideEdge ? (y2 < y1 ? -14 : y2 > y1 ? 14 : -15) : 0;
        const pillX = midX;
        const pillY = midY + labelOffsetY;
        const labelText = edge.label ?? "";
        const pillWidth = Math.max(42, labelText.length * EDGE_LABEL_CHAR_WIDTH + 14);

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
            {labelText.length > 0 && (
              <g className="ws-edge-label-group" pointerEvents="none">
                <rect
                  className="ws-edge-label-pill"
                  x={pillX - pillWidth / 2}
                  y={pillY - EDGE_PILL_HEIGHT / 2}
                  width={pillWidth}
                  height={EDGE_PILL_HEIGHT}
                  rx={8}
                />
                <text
                  x={pillX}
                  y={pillY + 3}
                  textAnchor="middle"
                  fill="var(--text-muted)"
                  fontSize="8.8"
                  fontFamily="monospace"
                >
                  {labelText}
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
        const labelId = `${mapId}-${node.id}-label`;
        const kindId = `${mapId}-${node.id}-kind`;
        const wrapped = wrapNodeLabel(node.label);
        const isTwoLine = wrapped.lines.length > 1;
        return (
          <g
            key={node.id}
            data-map-node="true"
            role="button"
            tabIndex={0}
            aria-pressed={selected}
            aria-labelledby={`${labelId} ${kindId}`}
            onClick={() => onSelectNode(node.id)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onSelectNode(node.id);
              }
            }}
            className="ws-map-node"
          >
            {wrapped.truncated && <title>{node.label}</title>}
            <rect
              x={pos.x - MAP_NODE_HALF_W}
              y={pos.y - MAP_NODE_HALF_H}
              width={MAP_NODE_WIDTH}
              height={MAP_NODE_HEIGHT}
              rx={node.kind === "start" || node.kind === "goal" ? MAP_NODE_HALF_H : 10}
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
              id={labelId}
              x={pos.x}
              y={isTwoLine ? pos.y - 10 : pos.y - 2}
              textAnchor="middle"
              fill="var(--text)"
              fontSize="10.5"
              fontWeight="600"
            >
              {wrapped.lines.map((line, idx) => (
                <tspan key={`${node.id}-ln-${idx}`} x={pos.x} dy={idx === 0 ? 0 : 12}>
                  {line}
                </tspan>
              ))}
            </text>
            <text
              id={kindId}
              x={pos.x}
              y={isTwoLine ? pos.y + 18 : pos.y + 14}
              textAnchor="middle"
              fill="var(--text-muted)"
              fontSize="8.5"
              fontFamily="monospace"
            >
              {node.kind}
            </text>
          </g>
        );
      })}
    </>
  );
});
