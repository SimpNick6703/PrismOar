import { describe, expect, it } from "vitest";
import {
  chooseBestBotMove,
  createInitialDuel,
  describeDuelCell,
  findWinningLine,
  getAdjacentCells,
  getLegalMoves,
  playDuelCell,
  type DuelCell,
} from "../../src/client/minigame.js";

describe("center-line adjacent alignment duel (AI heuristic)", () => {
  it("enforces exact 3x3 orthogonal + center-diagonal adjacency", () => {
    expect(getAdjacentCells(4)).toEqual([0, 1, 2, 3, 5, 6, 7, 8]);
    expect(getAdjacentCells(0)).toEqual([1, 3, 4]);
    expect(getAdjacentCells(2)).toEqual([1, 4, 5]);
    expect(getAdjacentCells(6)).toEqual([3, 4, 7]);
    expect(getAdjacentCells(8)).toEqual([4, 5, 7]);
    expect(getAdjacentCells(1)).toEqual([0, 2, 4]);
    expect(getAdjacentCells(3)).toEqual([0, 4, 6]);
    expect(getAdjacentCells(5)).toEqual([2, 4, 8]);
    expect(getAdjacentCells(7)).toEqual([4, 6, 8]);
  });

  it("counts only straight lines through the center as wins", () => {
    const outerBottom: readonly DuelCell[] = [
      "player", "player", null,
      null, null, "player",
      "bot", "bot", "bot",
    ];
    expect(findWinningLine(outerBottom, "bot")).toBeNull();

    const outerLeft: readonly DuelCell[] = [
      "player", null, null,
      "player", null, "bot",
      "player", "bot", "bot",
    ];
    expect(findWinningLine(outerLeft, "player")).toBeNull();

    const centerDiag: readonly DuelCell[] = [
      "bot", null, null,
      "player", "bot", "player",
      null, "player", "bot",
    ];
    expect(findWinningLine(centerDiag, "bot")).toEqual([0, 4, 8]);

    const centerCross: readonly DuelCell[] = [
      null, "player", null,
      "bot", "player", "bot",
      "bot", "player", null,
    ];
    expect(findWinningLine(centerCross, "player")).toEqual([1, 4, 7]);
  });

  it("starts directly in movement phase with 3 player and 3 bot pieces and no immediate win", () => {
    for (let seed = 0; seed < 10; seed += 1) {
      const state = createInitialDuel();
      expect(state.cells.filter((c) => c === "player")).toHaveLength(3);
      expect(state.cells.filter((c) => c === "bot")).toHaveLength(3);
      expect(state.status).toBe("playing");
      expect(findWinningLine(state.cells, "player")).toBeNull();
      expect(findWinningLine(state.cells, "bot")).toBeNull();
    }
  });

  it("restricts player moves strictly to adjacent empty cells", () => {
    const state = {
      cells: [
        "player", null, "player",
        null, null, "player",
        "bot", "bot", "bot",
      ] as readonly DuelCell[],
      status: "playing" as const,
      selectedIndex: 5,
      winningLine: null,
      moves: 0,
      score: { player: 0, bot: 0 },
    };

    // Legal from 5 are [2, 4, 8]; 1 is an invalid edge-to-edge diagonal.
    const illegal = playDuelCell(state, 1);
    expect(illegal.cells[5]).toBe("player");
    expect(illegal.cells[1]).toBeNull();
    expect(illegal.moves).toBe(0);

    // 4 is adjacent and empty, so moving 5 -> 4 succeeds and bot responds.
    const legal = playDuelCell(state, 4);
    expect(legal.cells[5]).toBeNull();
    expect(legal.cells[4]).toBe("player");
    expect(legal.moves).toBe(1);
    expect(legal.selectedIndex).toBeNull();
  });

  it("heuristic bot takes an immediate win and blocks an immediate player win", () => {
    const botWinBoard: readonly DuelCell[] = [
      "player", "bot", "player",
      "player", null, null,
      null, "bot", "bot",
    ];
    // Bot can move 8 -> 4 to complete [1, 4, 7] or 8 -> 4? Check legal win:
    const botWinMove = chooseBestBotMove(botWinBoard);
    expect(botWinMove).not.toBeNull();
    expect(botWinMove?.to).toBe(4);
    const wonBoard = [...botWinBoard];
    if (botWinMove !== null) {
      wonBoard[botWinMove.from] = null;
      wonBoard[botWinMove.to] = "bot";
    }
    expect(findWinningLine(wonBoard, "bot")).toEqual([1, 4, 7]);

    const blockBoard: readonly DuelCell[] = [
      null, "player", "bot",
      null, null, "bot",
      "bot", "player", "player",
    ];
    // Player threatens 1/7 -> 4 to complete [1, 4, 7]. Bot can reach 4 from 2, 5, or 6.
    const legal = getLegalMoves(blockBoard, "bot");
    expect(legal.some((m) => m.to === 4)).toBe(true);
    const blockMove = chooseBestBotMove(blockBoard);
    expect(blockMove?.to).toBe(4);
  });

  it("describes cell ARIA labels and aria-pressed states accurately", () => {
    expect(describeDuelCell(0, null, false, false, false)).toEqual({
      ariaLabel: "Cell 1, empty",
      ariaPressed: undefined,
    });
    expect(describeDuelCell(1, null, false, true, false)).toEqual({
      ariaLabel: "+, Cell 2, valid move",
      ariaPressed: undefined,
    });
    expect(describeDuelCell(2, "player", false, false, false)).toEqual({
      ariaLabel: "X, Cell 3, player",
      ariaPressed: false,
    });
    expect(describeDuelCell(4, "player", true, false, false)).toEqual({
      ariaLabel: "X, Cell 5, player, selected",
      ariaPressed: true,
    });
    expect(describeDuelCell(6, "bot", false, false, true)).toEqual({
      ariaLabel: "O, Cell 7, bot, winning line",
      ariaPressed: undefined,
    });
    expect(describeDuelCell(8, "player", false, false, true)).toEqual({
      ariaLabel: "X, Cell 9, player, winning line",
      ariaPressed: false,
    });
  });
});
