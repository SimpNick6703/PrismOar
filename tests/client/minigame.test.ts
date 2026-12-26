import { describe, expect, it } from "vitest";
import {
  chooseBotMove,
  createInitialDuel,
  findWinningLine,
  playDuelCell,
} from "../../src/client/minigame.js";

describe("straight-line alignment duel (100% client-side)", () => {
  it("starts with an empty 3x3 board, player turn, zero moves", () => {
    const state = createInitialDuel();
    expect(state.cells).toEqual(Array(9).fill(null));
    expect(state.status).toBe("playing");
    expect(state.moves).toBe(0);
    expect(state.selectedIndex).toBeNull();
    expect(state.winningLine).toBeNull();
  });

  it("places player piece and bot responds immediately without mutating prior state", () => {
    const initial = createInitialDuel();
    const after = playDuelCell(initial, 0);
    expect(initial.cells[0]).toBeNull();
    expect(after.cells[0]).toBe("player");
    expect(after.cells.filter((c) => c === "bot")).toHaveLength(1);
    expect(after.moves).toBe(1);
  });

  it("ignores clicks on occupied cells during placement phase", () => {
    const after = playDuelCell(createInitialDuel(), 4);
    const same = playDuelCell(after, 4);
    expect(same).toEqual(after);
  });

  it("detects horizontal, vertical, and diagonal winning lines", () => {
    expect(findWinningLine(["player", "player", "player", null, null, null, null, null, null], "player")).toEqual([0, 1, 2]);
    expect(findWinningLine([null, "bot", null, null, "bot", null, null, "bot", null], "bot")).toEqual([1, 4, 7]);
    expect(findWinningLine(["player", null, null, null, "player", null, null, null, "player"], "player")).toEqual([0, 4, 8]);
    expect(findWinningLine(["player", "bot", "player", null, null, null, null, null, null], "player")).toBeNull();
  });

  it("bot chooses an immediate winning move or blocks player win", () => {
    const winMove = chooseBotMove([
      "bot", "bot", null,
      "player", "player", null,
      null, null, null,
    ]);
    expect(winMove).toBe(2);

    const blockMove = chooseBotMove([
      "player", "player", null,
      "bot", null, null,
      null, null, null,
    ]);
    expect(blockMove).toBe(2);
  });

  it("shifts an existing player marker once 3 player pieces are placed", () => {
    const midGame = {
      cells: [
        "player", "bot", "player",
        "bot", null, null,
        null, "player", "bot",
      ] as const,
      status: "playing" as const,
      selectedIndex: null,
      winningLine: null,
      moves: 3,
    };
    const selected = playDuelCell(midGame, 7);
    expect(selected.selectedIndex).toBe(7);
    expect(selected.moves).toBe(3);

    const moved = playDuelCell(selected, 4);
    expect(moved.selectedIndex).toBeNull();
    expect(moved.cells[7]).toBeNull();
    expect(moved.cells[4]).toBe("player");
    expect(moved.moves).toBe(4);
  });
});
