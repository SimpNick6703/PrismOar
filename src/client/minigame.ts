export interface MiniGameState {
  readonly size: 3;
  readonly cells: readonly boolean[];
  readonly moves: number;
  readonly solved: boolean;
}

const WIN_LINES: readonly (readonly [number, number, number])[] = [
  [0, 1, 2],
  [3, 4, 5],
  [6, 7, 8],
  [0, 3, 6],
  [1, 4, 7],
  [2, 5, 8],
  [0, 4, 8],
  [2, 4, 6],
];

const INITIAL_CELLS: readonly boolean[] = [
  true, false, false,
  false, false, true,
  false, true, false,
];

/**
 * Checks whether any straight row, column, or diagonal is fully aligned.
 *
 * Example:
 * ```ts
 * isBoardSolved([true, true, true, false, false, false, false, false, false]); // true
 * ```
 */
export function isBoardSolved(cells: readonly boolean[]): boolean {
  if (cells.length !== 9) {
    return false;
  }
  return WIN_LINES.some(
    ([a, b, c]) => cells[a] === true && cells[b] === true && cells[c] === true,
  );
}

/**
 * Creates a fresh deterministic starting board with zero moves.
 *
 * Example:
 * ```ts
 * const board = createInitialBoard();
 * ```
 */
export function createInitialBoard(): MiniGameState {
  const cells = [...INITIAL_CELLS];
  return {
    size: 3,
    cells,
    moves: 0,
    solved: isBoardSolved(cells),
  };
}

/**
 * Returns a new board state with the cell at `index` toggled, or the unchanged
 * state if the index is out of bounds.
 *
 * Example:
 * ```ts
 * const next = applyCellToggle(createInitialBoard(), 4);
 * ```
 */
export function applyCellToggle(state: MiniGameState, index: number): MiniGameState {
  if (!Number.isInteger(index) || index < 0 || index >= state.cells.length) {
    return state;
  }
  const nextCells = state.cells.map((value, idx) => (idx === index ? !value : value));
  return {
    size: 3,
    cells: nextCells,
    moves: state.moves + 1,
    solved: isBoardSolved(nextCells),
  };
}
