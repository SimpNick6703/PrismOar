import { useState, type ReactElement } from "react";
import { applyCellToggle, createInitialBoard } from "../minigame.js";

/**
 * Optional 100% client-side corner straight-line alignment mini-game.
 * Performs zero network calls and has no progression gates or rewards.
 *
 * Example:
 * ```tsx
 * <CircuitMiniGame />
 * ```
 */
export function CircuitMiniGame(): ReactElement {
  const [open, setOpen] = useState(false);
  const [board, setBoard] = useState(() => createInitialBoard());

  if (!open) {
    return (
      <div className="minigame-dock">
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => setOpen(true)}
        >
          Board Mini-Game
        </button>
      </div>
    );
  }

  return (
    <aside className="minigame-dock" aria-label="Circuit Alignment Mini-Game">
      <div className="minigame-card">
        <div className="tile-head">
          <span className="tile-tag">local only</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setOpen(false)}
          >
            Hide
          </button>
        </div>
        <p className="starter-meta">
          Align 3 active nodes in a straight line. Moves: {board.moves}
        </p>
        <div className="minigame-grid">
          {board.cells.map((active, idx) => (
            <button
              key={idx}
              type="button"
              className={`minigame-cell${active ? " on" : ""}`}
              aria-pressed={active}
              aria-label={`Node ${idx + 1}`}
              onClick={() => setBoard((prev) => applyCellToggle(prev, idx))}
            >
              {active ? "O" : "."}
            </button>
          ))}
        </div>
        <div className="tile-head">
          <span className="starter-meta">
            {board.solved ? "Line aligned" : "Unsolved"}
          </span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setBoard(createInitialBoard())}
          >
            Reset
          </button>
        </div>
      </div>
    </aside>
  );
}
