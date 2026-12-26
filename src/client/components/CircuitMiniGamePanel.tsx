import { useState, type ReactElement } from "react";
import { createInitialDuel, getAdjacentCells, playDuelCell } from "../minigame.js";

export interface CircuitMiniGamePanelProps {
  readonly open: boolean;
  readonly onHide: () => void;
}

/**
 * Lazy-loaded expanded 3x3 adjacent alignment duel board against the local AI.
 * Keeps duel state across hide/reopen once loaded.
 */
export function CircuitMiniGamePanel({ open, onHide }: CircuitMiniGamePanelProps): ReactElement | null {
  const [state, setState] = useState(() => createInitialDuel());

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
    <aside className="minigame-dock" aria-label="Adjacent Alignment Duel vs AI">
      <div className="minigame-card">
        <div className="tile-head">
          <span className="tile-tag">vs ai</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={onHide}
          >
            Hide
          </button>
        </div>
        <p className="starter-meta">{hint}</p>
        <div className="starter-meta">
          You (X): {state.score.player} · AI (O): {state.score.bot} · Moves: {state.moves}
        </div>
        <div className="minigame-grid">
          {state.cells.map((owner, idx) => {
            const isSelected = state.selectedIndex === idx;
            const isValidTarget = validTargets.has(idx);
            const isWin = state.winningLine?.includes(idx) ?? false;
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
                aria-label={`Cell ${idx + 1} ${owner ?? (isValidTarget ? "valid move" : "empty")}`}
                onClick={() => setState((prev) => playDuelCell(prev, idx))}
              >
                {owner === "player" ? "X" : owner === "bot" ? "O" : isValidTarget ? "+" : ""}
              </button>
            );
          })}
        </div>
        <div className="tile-head">
          <span className="starter-meta">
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
