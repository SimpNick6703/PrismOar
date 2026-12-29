import {
  useRef,
  type KeyboardEvent,
  type PointerEvent,
  type ReactElement,
} from "react";

export interface PaneResizerProps {
  readonly orientation: "vertical" | "horizontal";
  readonly label: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly defaultValue: number;
  readonly invertDrag?: boolean | undefined;
  readonly onChange: (nextValue: number) => void;
  readonly className?: string | undefined;
}

const KEY_STEP_PX = 16;
const KEY_LARGE_STEP_PX = 48;

function clampSize(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.max(min, Math.min(max, Math.round(value)));
}

/**
 * Accessible click-hold drag splitter handle for resizing workspace panes
 * using Pointer Events and keyboard arrow controls.
 */
export function PaneResizer({
  orientation,
  label,
  value,
  min,
  max,
  defaultValue,
  invertDrag = false,
  onChange,
  className,
}: PaneResizerProps): ReactElement {
  const dragRef = useRef<{
    active: boolean;
    startPos: number;
    originValue: number;
  }>({ active: false, startPos: 0, originValue: value });

  const isVertical = orientation === "vertical";

  function handlePointerDown(e: PointerEvent<HTMLDivElement>): void {
    e.preventDefault();
    dragRef.current = {
      active: true,
      startPos: isVertical ? e.clientX : e.clientY,
      originValue: value,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function handlePointerMove(e: PointerEvent<HTMLDivElement>): void {
    if (!dragRef.current.active) {
      return;
    }
    const pos = isVertical ? e.clientX : e.clientY;
    const rawDelta = pos - dragRef.current.startPos;
    const delta = invertDrag ? -rawDelta : rawDelta;
    onChange(clampSize(dragRef.current.originValue + delta, min, max));
  }

  function handlePointerEnd(e: PointerEvent<HTMLDivElement>): void {
    if (dragRef.current.active) {
      dragRef.current.active = false;
    }
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore if pointer capture was already released.
    }
  }

  function handleKeyDown(e: KeyboardEvent<HTMLDivElement>): void {
    const step = e.shiftKey ? KEY_LARGE_STEP_PX : KEY_STEP_PX;
    if (isVertical && e.key === "ArrowLeft") {
      e.preventDefault();
      onChange(clampSize(value + (invertDrag ? step : -step), min, max));
    } else if (isVertical && e.key === "ArrowRight") {
      e.preventDefault();
      onChange(clampSize(value + (invertDrag ? -step : step), min, max));
    } else if (!isVertical && e.key === "ArrowUp") {
      e.preventDefault();
      onChange(clampSize(value + (invertDrag ? step : -step), min, max));
    } else if (!isVertical && e.key === "ArrowDown") {
      e.preventDefault();
      onChange(clampSize(value + (invertDrag ? -step : step), min, max));
    } else if (e.key === "Home") {
      e.preventDefault();
      onChange(clampSize(defaultValue, min, max));
    } else if (e.key === "End") {
      e.preventDefault();
      onChange(clampSize(max, min, max));
    }
  }

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation={orientation}
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={clampSize(value, min, max)}
      title={`${label} (drag or use arrow keys; Home resets)`}
      className={`ws-resizer ws-resizer-${orientation}${className ? ` ${className}` : ""}`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
      onKeyDown={handleKeyDown}
      onDoubleClick={() => onChange(clampSize(defaultValue, min, max))}
    />
  );
}
