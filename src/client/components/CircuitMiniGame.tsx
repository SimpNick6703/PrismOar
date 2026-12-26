import { useState, type ReactElement } from "react";
import { createInitialDuel, playDuelCell } from "../minigame.js";

/**
 * Optional 100% client-side 3x3 straight-line alignment duel against a local bot.
 * Phase 1: place up to 3 markers. Phase 2: select a marker and shift it to an empty cell.
 * Performs zero network calls and has no progression gates or rewards.
 *
 * Example:
 * ```tsx
 * <CircuitMiniGame />
 * ```
 */
export function CircuitMiniGame(): ReactElement {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState(() => createInitialDuel());

  const playerCount = state.cells.filter((c) => c === "player").length;
  const botCount = state.cells.filter((c) => c === "bot").length;

  const hint =
    state.status === "player_won"
      ? "You aligned 3 in a line."
      : state.status === "bot_won"
        ? "Bot aligned 3 in a line."
        : playerCount < 3
          ? "Place 3 markers to align a line before the bot."
          : state.selectedIndex === null
            ? "Select one of your markers (X) to move it."
            : "Click an empty square to move your marker.";

  if (!open) {
    return (
      <div className="minigame-dock">
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => setOpen(true)}
        >
          Board Duel
        </button>
      </div>
    );
  }

  return (
    <aside className="minigame-dock" aria-label="Straight-Line Board Duel">
      <div className="minigame-card">
        <div className="tile-head">
          <span className="tile-tag">board duel</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setOpen(false)}
          >
            Hide
          </button>
        </div>
        <p className="starter-meta">{hint}</p>
        <div className="starter-meta">
          You (X): {playerCount}/3 · Bot (O): {botCount}/3 · Moves: {state.moves}
        </div>
        <div className="minigame-grid">
          {state.cells.map((owner, idx) => {
            const isSelected = state.selectedIndex === idx;
            const isWin = state.winningLine?.includes(idx) ?? false;
            const classes = [
              "minigame-cell",
              owner === "player" ? "on" : "",
              owner === "bot" ? "bot" : "",
              isSelected ? "selected" : "",
              isWin ? "win" : "",
            ]
              .filter(Boolean)
              .join(" ");
            return (
              <button
                key={idx}
                type="button"
                className={classes}
                aria-label={`Cell ${idx + 1} ${owner ?? "empty"}`}
                onClick={() => setState((prev) => playDuelCell(prev, idx))}
              >
                {owner === "player" ? "X" : owner === "bot" ? "O" : ""}
              </button>
            );
          })}
        </div>
        <div className="tile-head">
          <span className="starter-meta">
            {state.status === "playing" ? "Local · 0 API calls" : "Round complete"}
          </span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setState(createInitialDuel())}
          >
            Reset
          </button>
        </div>
      </div>
    </aside>
  );
}
