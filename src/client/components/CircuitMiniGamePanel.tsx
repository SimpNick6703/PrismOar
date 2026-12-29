import { useEffect, useRef, useState, type ReactElement } from "react";
import {
  createInitialDuel,
  describeDuelCell,
  getAdjacentCells,
  playDuelCell,
} from "../minigame.js";

export interface CircuitMiniGamePanelProps {
  readonly open: boolean;
  readonly autoFocusOnOpen?: boolean;
  readonly onOpenFocusConsumed?: () => void;
  readonly onHide: (returnFocus: boolean) => void;
}

/**
 * Lazy-loaded expanded 3x3 adjacent alignment duel board against the local AI.
 * Keeps duel state across hide/reopen once loaded.
 */
export function CircuitMiniGamePanel({
  open,
  autoFocusOnOpen = false,
  onOpenFocusConsumed,
  onHide,
}: CircuitMiniGamePanelProps): ReactElement | null {
  const [state, setState] = useState(() => createInitialDuel());
  const dockRef = useRef<HTMLDivElement | null>(null);
  const hideButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open || !autoFocusOnOpen) {
      return;
    }
    hideButtonRef.current?.focus();
    onOpenFocusConsumed?.();
  }, [open, autoFocusOnOpen, onOpenFocusConsumed]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        const focusInsideDock =
          dockRef.current !== null &&
          document.activeElement !== null &&
          dockRef.current.contains(document.activeElement);
        onHide(focusInsideDock);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onHide]);

  if (!open) {
    return null;
  }

  const validTargets = new Set<number>(
    state.selectedIndex !== null
      ? getAdjacentCells(state.selectedIndex).filter((idx) => state.cells[idx] === null)
      : [],
  );

  const hint =
    state.status === "player_won"
      ? "You aligned a center line."
      : state.status === "bot_won"
        ? "AI aligned a center line."
        : state.selectedIndex === null
          ? "Pick X, then move to a + cell. Align 3 through the center to win."
          : validTargets.size > 0
            ? "Move to a + cell (row/col/center diagonal)."
            : "No adjacent empty cells for that marker.";

  return (
    <div
      ref={dockRef}
      role="group"
      id="board-duel-panel"
      className="minigame-popover"
      aria-label="Adjacent Alignment Duel vs AI"
    >
      <div className="minigame-card">
        <div className="tile-head">
          <span className="tile-tag">vs ai</span>
          <button
            ref={hideButtonRef}
            type="button"
            className="btn btn-sm"
            aria-expanded={true}
            aria-controls="board-duel-panel"
            onClick={() => onHide(true)}
          >
            Hide
          </button>
        </div>
        <p className="starter-meta" role="status" aria-live="polite">
          {hint}
        </p>
        <div className="starter-meta">
          You (X): {state.score.player} · AI (O): {state.score.bot} · Moves: {state.moves}
        </div>
        <div className="minigame-grid">
          {state.cells.map((owner, idx) => {
            const isSelected = state.selectedIndex === idx;
            const isValidTarget = validTargets.has(idx);
            const isWin = state.winningLine?.includes(idx) ?? false;
            const cellA11y = describeDuelCell(idx, owner, isSelected, isValidTarget, isWin);
            const classes = [
              "minigame-cell",
              owner === "player" ? "on" : "",
              owner === "bot" ? "bot" : "",
              isSelected ? "selected" : "",
              isValidTarget ? "valid" : "",
              isWin ? "win" : "",
            ]
              .filter(Boolean)
              .join(" ");
            return (
              <button
                key={idx}
                type="button"
                className={classes}
                aria-label={cellA11y.ariaLabel}
                aria-pressed={cellA11y.ariaPressed}
                onClick={() => setState((prev) => playDuelCell(prev, idx))}
              >
                {owner === "player" ? "X" : owner === "bot" ? "O" : isValidTarget ? "+" : ""}
              </button>
            );
          })}
        </div>
        <div className="tile-head">
          <span className="starter-meta" role="status" aria-live="polite">
            {state.status === "playing" ? "Adjacent only · local" : "Round over"}
          </span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setState((prev) => createInitialDuel(prev.score))}
          >
            New Game
          </button>
        </div>
      </div>
    </div>
  );
}
