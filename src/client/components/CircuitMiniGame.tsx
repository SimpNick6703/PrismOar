import { useEffect, useRef, useState, type ReactElement } from "react";
import {
  createInitialDuel,
  describeDuelCell,
  getAdjacentCells,
  playDuelCell,
} from "../minigame.js";

/**
 * Optional 100% client-side AI-only 3x3 adjacent alignment duel.
 * Each side starts with 3 markers; only orthogonal and center-diagonal moves
 * are permitted, and only straight lines passing through the center win.
 *
 * Example:
 * ```tsx
 * <CircuitMiniGame />
 * ```
 */
export function CircuitMiniGame(): ReactElement {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState(() => createInitialDuel());
  const dockRef = useRef<HTMLElement | null>(null);
  const launcherRef = useRef<HTMLButtonElement | null>(null);
  const hideButtonRef = useRef<HTMLButtonElement | null>(null);
  const hasInteractedRef = useRef(false);
  const returnFocusRef = useRef(false);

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
        returnFocusRef.current = focusInsideDock;
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  useEffect(() => {
    if (!hasInteractedRef.current) {
      return;
    }
    if (open) {
      hideButtonRef.current?.focus();
    } else if (returnFocusRef.current) {
      returnFocusRef.current = false;
      launcherRef.current?.focus();
    }
  }, [open]);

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

  if (!open) {
    return (
      <div className="minigame-dock">
        <button
          ref={launcherRef}
          type="button"
          className="btn btn-sm"
          aria-expanded={false}
          aria-controls="board-duel-panel"
          onClick={() => {
            hasInteractedRef.current = true;
            setOpen(true);
          }}
        >
          Board Duel
        </button>
      </div>
    );
  }

  return (
    <aside
      ref={dockRef}
      id="board-duel-panel"
      className="minigame-dock"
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
            onClick={() => {
              returnFocusRef.current = true;
              setOpen(false);
            }}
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
    </aside>
  );
}
