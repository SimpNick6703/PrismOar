import { memo, useId, type ReactElement } from "react";
import type { LearningMap as LearningMapModel } from "../../../shared/learning-map.js";
import { nodeStroke, type Orientation } from "./parsers.js";

export interface LearningMapSvgContentProps {
  readonly learningMap: LearningMapModel;
  readonly nodeCoords: ReadonlyMap<string, { readonly x: number; readonly y: number }>;
  readonly orientation: Orientation;
  readonly selectedNodeId: string;
  readonly onSelectNode: (nodeId: string) => void;
}

export const LearningMapSvgContent = memo(function LearningMapSvgContent({
  learningMap,
  nodeCoords,
  orientation,
  selectedNodeId,
  onSelectNode,
}: LearningMapSvgContentProps): ReactElement {
  const mapId = useId();
  return (
    <>
      {learningMap.edges.map((edge) => {
        const from = nodeCoords.get(edge.src);
        const to = nodeCoords.get(edge.dst);
        if (from === undefined || to === undefined) {
          return null;
        }
        const isDotted = edge.style === "dotted";
        const x1 = orientation === "LR" ? from.x + 68 : from.x;
        const y1 = orientation === "LR" ? from.y : from.y + 24;
        const x2 = orientation === "LR" ? to.x - 68 : to.x;
        const y2 = orientation === "LR" ? to.y : to.y - 24;
        const d =
          orientation === "LR"
            ? `M ${x1} ${y1} C ${(x1 + x2) / 2} ${y1}, ${(x1 + x2) / 2} ${y2}, ${x2} ${y2}`
            : `M ${x1} ${y1} C ${x1} ${(y1 + y2) / 2}, ${x2} ${(y1 + y2) / 2}, ${x2} ${y2}`;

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
            {edge.label && (
              <text
                x={(from.x + to.x) / 2}
                y={(from.y + to.y) / 2 - 6}
                textAnchor="middle"
                fill="var(--text-dim)"
                fontSize="9"
                fontFamily="monospace"
              >
                {edge.label}
              </text>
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
        const truncated = node.label.length > 20;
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
            {truncated && <title>{node.label}</title>}
            <rect
              x={pos.x - 68}
              y={pos.y - 24}
              width={136}
              height={48}
              rx={node.kind === "start" || node.kind === "goal" ? 24 : 8}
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
              y={pos.y - 2}
              textAnchor="middle"
              fill="var(--text)"
              fontSize="10.5"
              fontWeight="600"
            >
              {truncated ? `${node.label.slice(0, 18)}...` : node.label}
            </text>
            <text
              id={kindId}
              x={pos.x}
              y={pos.y + 13}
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
