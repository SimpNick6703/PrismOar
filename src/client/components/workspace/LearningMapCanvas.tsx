import {
  useMemo,
  useRef,
  type PointerEvent,
  type ReactElement,
  type WheelEvent,
} from "react";
import type { LearningMap } from "../../../shared/learning-map.js";
import { computeMapLayout, nodeStroke, type Orientation } from "./types.js";

export interface LearningMapCanvasProps {
  readonly learningMap: LearningMap;
  readonly orientation: Orientation;
  readonly activeTopicTitle: string;
  readonly selectedNodeId: string;
  readonly zoom: number;
  readonly pan: { readonly x: number; readonly y: number };
  readonly onSelectNode: (nodeId: string) => void;
  readonly onChangeZoom: (updater: (prev: number) => number) => void;
  readonly onChangePan: (next: { readonly x: number; readonly y: number }) => void;
  readonly onResetView: () => void;
}

/**
 * Interactive pan-and-zoom SVG canvas rendering the state-machine Learning Map.
 */
export function LearningMapCanvas({
  learningMap,
  orientation,
  activeTopicTitle,
  selectedNodeId,
  zoom,
  pan,
  onSelectNode,
  onChangeZoom,
  onChangePan,
  onResetView,
}: LearningMapCanvasProps): ReactElement {
  const dragRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  }>({ active: false, startX: 0, startY: 0, originX: 0, originY: 0 });

  const { nodeCoords, canvasW, canvasH } = useMemo(
    () => computeMapLayout(learningMap, orientation),
    [learningMap, orientation],
  );

  function handleWheel(e: WheelEvent<HTMLDivElement>): void {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 0.89;
    onChangeZoom((prev) => Math.max(0.45, Math.min(2.5, Number((prev * factor).toFixed(2)))));
  }

  function handlePointerDown(e: PointerEvent<HTMLDivElement>): void {
    if ((e.target as HTMLElement).closest("[data-map-node='true']") !== null) {
      return;
    }
    dragRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      originX: pan.x,
      originY: pan.y,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function handlePointerMove(e: PointerEvent<HTMLDivElement>): void {
    if (!dragRef.current.active) {
      return;
    }
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    onChangePan({ x: dragRef.current.originX + dx, y: dragRef.current.originY + dy });
  }

  function handlePointerUp(e: PointerEvent<HTMLDivElement>): void {
    dragRef.current.active = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore if capture was already released.
    }
  }

  return (
    <div className="panel ws-map-panel">
      <div className="panel-head">
        <strong>
          LEARNING MAP ({orientation}) · {activeTopicTitle}
        </strong>
        <div className="ws-toolbar-right">
          <button
            type="button"
            className="btn btn-sm"
            aria-label="Zoom out"
            onClick={() => onChangeZoom((z) => Math.max(0.45, Number((z - 0.15).toFixed(2))))}
          >
            -
          </button>
          <span className="starter-meta">{Math.round(zoom * 100)}%</span>
          <button
            type="button"
            className="btn btn-sm"
            aria-label="Zoom in"
            onClick={() => onChangeZoom((z) => Math.min(2.5, Number((z + 0.15).toFixed(2))))}
          >
            +
          </button>
          <button type="button" className="btn btn-sm" onClick={onResetView}>
            Reset
          </button>
        </div>
      </div>

      <div
        className="ws-pan-viewport"
        onWheel={handleWheel}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
      >
        <svg
          className="ws-pan-svg"
          viewBox={`0 0 ${canvasW} ${canvasH}`}
          style={{
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            transformOrigin: "center center",
          }}
          role="img"
          aria-label="Interactive state-machine learning map"
        >
          <defs>
            <marker
              id="map-arrow"
              markerWidth="8"
              markerHeight="8"
              refX="7"
              refY="4"
              orient="auto"
            >
              <path d="M 0 0 L 8 4 L 0 8 z" fill="var(--text-dim)" />
            </marker>
          </defs>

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
            return (
              <g
                key={node.id}
                data-map-node="true"
                role="button"
                tabIndex={0}
                aria-label={`${node.label} (${node.kind})`}
                onClick={() => onSelectNode(node.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelectNode(node.id);
                  }
                }}
                style={{ cursor: "pointer" }}
              >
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
                  x={pos.x}
                  y={pos.y - 2}
                  textAnchor="middle"
                  fill="var(--text)"
                  fontSize="10.5"
                  fontWeight="600"
                >
                  {node.label.length > 20 ? `${node.label.slice(0, 18)}...` : node.label}
                </text>
                <text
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
        </svg>
      </div>
      <div className="ws-map-footer">
        <span>Scroll to zoom · Click &amp; drag to pan · Solid = main path · Dotted = detour / next</span>
      </div>
    </div>
  );
}
