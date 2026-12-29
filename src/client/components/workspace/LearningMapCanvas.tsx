import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactElement,
} from "react";
import type { LearningMap as LearningMapModel } from "../../../shared/learning-map.js";
import {
  clampZoom,
  computeMapBaseScale,
  isMapNodeTarget,
  MAX_MAP_ZOOM,
  MIN_MAP_ZOOM,
  screenDeltaToSvgDelta,
} from "../../workspace-state.js";
import { PanelHeader } from "../PanelHeader.js";
import { LearningMapSvgContent, statusTagForNode } from "./LearningMapSvgContent.js";
import { MAP_NODE_HEIGHT, PAN_STEP_PX, type Orientation } from "./parsers.js";

export { MAX_MAP_ZOOM };
export const MIN_MAP_NODE_TARGET_PX = 36;

/**
 * Computes the minimum initial zoom level needed so interactive Learning Map
 * nodes (MAP_NODE_HEIGHT SVG units tall) render at least MIN_MAP_NODE_TARGET_PX
 * CSS pixels tall inside the viewport.
 */
export function computeMinInitialZoom(
  canvasW: number,
  canvasH: number,
  viewportW: number,
  viewportH: number,
): number {
  if (
    !Number.isFinite(canvasW) ||
    canvasW <= 0 ||
    !Number.isFinite(viewportW) ||
    viewportW <= 0
  ) {
    return 1;
  }
  const scaleX = viewportW / canvasW;
  const scaleY =
    Number.isFinite(canvasH) && canvasH > 0 && Number.isFinite(viewportH) && viewportH > 0
      ? viewportH / canvasH
      : scaleX;
  const baseScale = Math.min(scaleX, scaleY);
  if (baseScale <= 0) {
    return 1;
  }
  const renderedNodeHeight = MAP_NODE_HEIGHT * baseScale;
  if (renderedNodeHeight >= MIN_MAP_NODE_TARGET_PX) {
    return 1;
  }
  const required = MIN_MAP_NODE_TARGET_PX / renderedNodeHeight;
  const roundedUp = Math.ceil(required * 100) / 100;
  return Math.min(MAX_MAP_ZOOM, Math.max(1, roundedUp));
}

export interface LearningMapCanvasProps {
  readonly orientation: Orientation;
  readonly activeTopicTitle: string;
  readonly learningMap: LearningMapModel;
  readonly nodeCoords: ReadonlyMap<string, { readonly x: number; readonly y: number }>;
  readonly canvasW: number;
  readonly canvasH: number;
  readonly selectedNodeId: string;
  readonly onSelectNode: (nodeId: string) => void;
  readonly onAskAboutNode?: ((promptText: string) => void) | undefined;
  readonly viewResetKey: number;
}

export const LearningMapCanvas = memo(function LearningMapCanvas({
  orientation,
  activeTopicTitle,
  learningMap,
  nodeCoords,
  canvasW,
  canvasH,
  selectedNodeId,
  onSelectNode,
  onAskAboutNode,
  viewResetKey,
}: LearningMapCanvasProps): ReactElement {
  const selectedNode = learningMap.nodes.find((n) => n.id === selectedNodeId) ?? null;
  const [zoom, setZoom] = useState<number>(() =>
    computeMinInitialZoom(
      canvasW,
      canvasH,
      typeof window !== "undefined" && typeof window.innerWidth === "number" ? window.innerWidth : 0,
      0,
    ),
  );
  const [pan, setPan] = useState<{ readonly x: number; readonly y: number }>({ x: 0, y: 0 });
  const panViewportRef = useRef<HTMLDivElement | null>(null);
  const transformGroupRef = useRef<SVGGElement | null>(null);
  const zoomRef = useRef(zoom);
  const panRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const canvasSizeRef = useRef<{ w: number; h: number }>({ w: canvasW, h: canvasH });
  const nodeCoordsRef = useRef(nodeCoords);
  const selectedNodeIdRef = useRef(selectedNodeId);
  const dragRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    currentX: number;
    currentY: number;
    baseScale: number;
  }>({
    active: false,
    startX: 0,
    startY: 0,
    originX: 0,
    originY: 0,
    currentX: 0,
    currentY: 0,
    baseScale: 1,
  });

  zoomRef.current = zoom;
  panRef.current = { x: pan.x, y: pan.y };
  canvasSizeRef.current = { w: canvasW, h: canvasH };
  nodeCoordsRef.current = nodeCoords;
  selectedNodeIdRef.current = selectedNodeId;

  const formatMapTransform = useCallback(
    (x: number, y: number, scale: number, w: number, h: number): string => {
      return `translate(${x + w / 2} ${y + h / 2}) scale(${scale}) translate(${-w / 2} ${-h / 2})`;
    },
    [],
  );

  const applyTransform = useCallback(
    (x: number, y: number, scale: number): void => {
      if (transformGroupRef.current !== null) {
        const { w, h } = canvasSizeRef.current;
        transformGroupRef.current.setAttribute(
          "transform",
          formatMapTransform(x, y, scale, w, h),
        );
      }
    },
    [formatMapTransform],
  );

  const getInitialZoom = useCallback((): number => {
    const viewport = panViewportRef.current;
    const viewportW =
      viewport !== null && viewport.clientWidth > 0
        ? viewport.clientWidth
        : typeof window !== "undefined" && typeof window.innerWidth === "number"
          ? window.innerWidth
          : 0;
    const viewportH = viewport !== null && viewport.clientHeight > 0 ? viewport.clientHeight : 0;
    return computeMinInitialZoom(canvasW, canvasH, viewportW, viewportH);
  }, [canvasW, canvasH]);

  const resetLocalView = useCallback((): void => {
    const initialZoom = getInitialZoom();
    let nextPan = { x: 0, y: 0 };
    if (initialZoom > 1) {
      const target = nodeCoordsRef.current.get(selectedNodeIdRef.current);
      if (target !== undefined) {
        nextPan = {
          x: (canvasW / 2 - target.x) * initialZoom,
          y: (canvasH / 2 - target.y) * initialZoom,
        };
      }
    }
    setZoom(initialZoom);
    setPan(nextPan);
    zoomRef.current = initialZoom;
    panRef.current = nextPan;
    applyTransform(nextPan.x, nextPan.y, initialZoom);
  }, [applyTransform, canvasH, canvasW, getInitialZoom]);

  const fitMapToView = useCallback((): void => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
    zoomRef.current = 1;
    panRef.current = { x: 0, y: 0 };
    applyTransform(0, 0, 1);
  }, [applyTransform]);

  useEffect(() => {
    resetLocalView();
  }, [viewResetKey, orientation, resetLocalView]);

  useEffect(() => {
    const viewport = panViewportRef.current;
    if (viewport === null) {
      return;
    }
    const onWheel = (e: globalThis.WheelEvent): void => {
      e.preventDefault();
      setZoom((prev) => clampZoom(prev, e.deltaY));
    };
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      viewport.removeEventListener("wheel", onWheel);
    };
  }, []);

  function handlePointerDown(e: PointerEvent<HTMLDivElement>): void {
    if (e.button !== 0 || isMapNodeTarget(e.target)) {
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const baseScale = computeMapBaseScale(
      canvasSizeRef.current.w,
      canvasSizeRef.current.h,
      rect.width,
      rect.height,
    );
    dragRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      originX: panRef.current.x,
      originY: panRef.current.y,
      currentX: panRef.current.x,
      currentY: panRef.current.y,
      baseScale,
    };
    e.currentTarget.setAttribute("data-dragging", "true");
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function handlePointerMove(e: PointerEvent<HTMLDivElement>): void {
    if (!dragRef.current.active) {
      return;
    }
    const dxSvg = screenDeltaToSvgDelta(
      e.clientX - dragRef.current.startX,
      dragRef.current.baseScale,
    );
    const dySvg = screenDeltaToSvgDelta(
      e.clientY - dragRef.current.startY,
      dragRef.current.baseScale,
    );
    const nextX = dragRef.current.originX + dxSvg;
    const nextY = dragRef.current.originY + dySvg;
    dragRef.current.currentX = nextX;
    dragRef.current.currentY = nextY;
    applyTransform(nextX, nextY, zoomRef.current);
  }

  function handlePointerEnd(e: PointerEvent<HTMLDivElement>): void {
    if (dragRef.current.active) {
      dragRef.current.active = false;
      const finalX = dragRef.current.currentX;
      const finalY = dragRef.current.currentY;
      panRef.current = { x: finalX, y: finalY };
      setPan({ x: finalX, y: finalY });
    }
    e.currentTarget.removeAttribute("data-dragging");
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore if capture was already released.
    }
  }

  function panBy(dx: number, dy: number): void {
    const viewport = panViewportRef.current;
    const rect = viewport !== null ? viewport.getBoundingClientRect() : null;
    const baseScale =
      rect !== null
        ? computeMapBaseScale(
            canvasSizeRef.current.w,
            canvasSizeRef.current.h,
            rect.width,
            rect.height,
          )
        : 1;
    const scaledDx = screenDeltaToSvgDelta(dx, baseScale);
    const scaledDy = screenDeltaToSvgDelta(dy, baseScale);
    setPan((prev) => {
      const next = { x: prev.x + scaledDx, y: prev.y + scaledDy };
      panRef.current = next;
      return next;
    });
  }

  function handleViewportKeyDown(e: KeyboardEvent<HTMLDivElement>): void {
    const target = e.target;
    if (
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement
    ) {
      return;
    }
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      panBy(PAN_STEP_PX, 0);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      panBy(-PAN_STEP_PX, 0);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      panBy(0, PAN_STEP_PX);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      panBy(0, -PAN_STEP_PX);
    }
  }

  return (
    <div className="panel ws-map-panel">
      <PanelHeader title={`LEARNING MAP (${orientation}) · ${activeTopicTitle}`}>
        <div className="ws-toolbar-right">
          <button
            type="button"
            className="btn btn-sm"
            aria-label="Pan left"
            onClick={() => panBy(PAN_STEP_PX, 0)}
          >
            Left
          </button>
          <button
            type="button"
            className="btn btn-sm"
            aria-label="Pan up"
            onClick={() => panBy(0, PAN_STEP_PX)}
          >
            Up
          </button>
          <button
            type="button"
            className="btn btn-sm"
            aria-label="Pan down"
            onClick={() => panBy(0, -PAN_STEP_PX)}
          >
            Down
          </button>
          <button
            type="button"
            className="btn btn-sm"
            aria-label="Pan right"
            onClick={() => panBy(-PAN_STEP_PX, 0)}
          >
            Right
          </button>
          <button
            type="button"
            className="btn btn-sm"
            aria-label="Zoom out"
            onClick={() =>
              setZoom((z) => Math.max(MIN_MAP_ZOOM, Number((z / 1.25).toFixed(2))))
            }
          >
            -
          </button>
          <span className="starter-meta">{Math.round(zoom * 100)}%</span>
          <button
            type="button"
            className="btn btn-sm"
            aria-label="Zoom in"
            onClick={() =>
              setZoom((z) => Math.min(MAX_MAP_ZOOM, Number((z * 1.25).toFixed(2))))
            }
          >
            +
          </button>
          <button type="button" className="btn btn-sm" onClick={fitMapToView}>
            Fit
          </button>
          <button type="button" className="btn btn-sm" onClick={resetLocalView}>
            Reset
          </button>
        </div>
      </PanelHeader>

      <div
        ref={panViewportRef}
        className="ws-pan-viewport"
        tabIndex={0}
        role="region"
        aria-label="Learning map viewport"
        onKeyDown={handleViewportKeyDown}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
      >
        <svg
          className="ws-pan-svg"
          viewBox={`0 0 ${canvasW} ${canvasH}`}
          role="group"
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
          <g
            ref={transformGroupRef}
            transform={formatMapTransform(pan.x, pan.y, zoom, canvasW, canvasH)}
          >
            <LearningMapSvgContent
              learningMap={learningMap}
              nodeCoords={nodeCoords}
              orientation={orientation}
              selectedNodeId={selectedNodeId}
              onSelectNode={onSelectNode}
            />
          </g>
        </svg>
      </div>
      {selectedNode !== null && (
        <div className="ws-node-inspector" role="region" aria-label="Selected learning node">
          <div className="ws-node-inspector-copy">
            <strong>{selectedNode.fullLabel ?? selectedNode.label}</strong>
            <span className="tile-tag">
              {statusTagForNode(selectedNode)} {selectedNode.kind}
            </span>
            {selectedNode.summary !== undefined && selectedNode.summary.length > 0 && (
              <span className="starter-meta">{selectedNode.summary}</span>
            )}
          </div>
          {onAskAboutNode !== undefined && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() =>
                onAskAboutNode(
                  `Let's ${selectedNode.status === "covered" ? "revisit" : "explore"} "${selectedNode.fullLabel ?? selectedNode.label}".`,
                )
              }
            >
              {selectedNode.status === "covered" ? "Revisit" : "Explore"}
            </button>
          )}
        </div>
      )}
      <div className="ws-map-footer">
        <span>
          Scroll to zoom · Drag, arrow keys, or buttons to pan · Solid = main path · Dotted = branch / detour · [done] [active] [next] [detour]
        </span>
      </div>
    </div>
  );
});
