import { describe, expect, it } from "vitest";
import {
  applyCellToggle,
  createInitialBoard,
  isBoardSolved,
} from "../../src/client/minigame.js";

describe("circuit alignment mini-game (100% client-side)", () => {
  it("creates a 3x3 board that is unsolved initially", () => {
    const state = createInitialBoard();
    expect(state.size).toBe(3);
    expect(state.cells).toHaveLength(9);
    expect(state.moves).toBe(0);
    expect(isBoardSolved(state.cells)).toBe(false);
  });

  it("toggles the selected cell and increments move counter without mutating input", () => {
    const initial = createInitialBoard();
    const next = applyCellToggle(initial, 4);
    expect(next.moves).toBe(1);
    expect(initial.moves).toBe(0);
    expect(next.cells[4]).not.toBe(initial.cells[4]);
  });

  it("ignores out-of-range cell indices safely", () => {
    const initial = createInitialBoard();
    const unchanged = applyCellToggle(initial, 99);
    expect(unchanged).toEqual(initial);
  });

  it("detects a solved straight-line alignment", () => {
    expect(isBoardSolved([true, true, true, false, false, false, false, false, false])).toBe(true);
    expect(isBoardSolved([false, false, false, true, true, true, false, false, false])).toBe(true);
    expect(isBoardSolved([true, false, false, true, false, false, true, false, false])).toBe(true);
    expect(isBoardSolved([true, false, false, false, true, false, false, false, true])).toBe(true);
    expect(isBoardSolved([true, true, false, false, false, true, false, false, false])).toBe(false);
  });
});
