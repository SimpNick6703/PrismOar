export type DuelOwner = "player" | "bot";
export type DuelCell = DuelOwner | null;
export type DuelStatus = "playing" | "player_won" | "bot_won";

export interface DuelState {
  readonly cells: readonly DuelCell[];
  readonly status: DuelStatus;
  readonly selectedIndex: number | null;
  readonly winningLine: readonly [number, number, number] | null;
  readonly moves: number;
}

const MAX_PIECES_PER_SIDE = 3;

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

const PRIORITY_CELLS: readonly number[] = [4, 0, 2, 6, 8, 1, 3, 5, 7];

function countPieces(cells: readonly DuelCell[], owner: DuelOwner): number {
  return cells.filter((cell) => cell === owner).length;
}

function emptyIndices(cells: readonly DuelCell[]): readonly number[] {
  const out: number[] = [];
  for (let i = 0; i < cells.length; i += 1) {
    if (cells[i] === null) {
      out.push(i);
    }
  }
  return out;
}

/**
 * Finds the first complete straight-line triple owned by `owner`, or null.
 *
 * Example:
 * ```ts
 * findWinningLine(["player", "player", "player", null, null, null, null, null, null], "player");
 * // [0, 1, 2]
 * ```
 */
export function findWinningLine(
  cells: readonly DuelCell[],
  owner: DuelOwner,
): readonly [number, number, number] | null {
  if (cells.length !== 9) {
    return null;
  }
  for (const line of WIN_LINES) {
    const [a, b, c] = line;
    if (cells[a] === owner && cells[b] === owner && cells[c] === owner) {
      return line;
    }
  }
  return null;
}

/**
 * Selects the bot's next placement cell: win immediately, block player win,
 * or claim the highest-priority open cell (center, then corners, then edges).
 *
 * Example:
 * ```ts
 * chooseBotMove(["bot", "bot", null, null, null, null, null, null, null]); // 2
 * ```
 */
export function chooseBotMove(cells: readonly DuelCell[]): number | null {
  const empties = emptyIndices(cells);
  if (empties.length === 0) {
    return null;
  }

  for (const idx of empties) {
    const trial = [...cells];
    trial[idx] = "bot";
    if (findWinningLine(trial, "bot") !== null) {
      return idx;
    }
  }

  for (const idx of empties) {
    const trial = [...cells];
    trial[idx] = "player";
    if (findWinningLine(trial, "player") !== null) {
      return idx;
    }
  }

  for (const preferred of PRIORITY_CELLS) {
    if (cells[preferred] === null) {
      return preferred;
    }
  }
  return empties[0] ?? null;
}

function applyBotTurn(cells: readonly DuelCell[]): DuelCell[] {
  const next = [...cells];
  const botCount = countPieces(next, "bot");

  if (botCount < MAX_PIECES_PER_SIDE) {
    const target = chooseBotMove(next);
    if (target !== null) {
      next[target] = "bot";
    }
    return next;
  }

  // Shift phase: try moving an existing bot marker to win or block.
  const botPieces: number[] = [];
  for (let i = 0; i < next.length; i += 1) {
    if (next[i] === "bot") {
      botPieces.push(i);
    }
  }
  const empties = emptyIndices(next);

  for (const from of botPieces) {
    for (const to of empties) {
      const trial = [...next];
      trial[from] = null;
      trial[to] = "bot";
      if (findWinningLine(trial, "bot") !== null) {
        return trial;
      }
    }
  }

  for (const from of botPieces) {
    for (const to of empties) {
      const blockCheck = [...next];
      blockCheck[to] = "player";
      if (findWinningLine(blockCheck, "player") !== null) {
        const trial = [...next];
        trial[from] = null;
        trial[to] = "bot";
        return trial;
      }
    }
  }

  const fallbackFrom = botPieces[0];
  const fallbackTo = empties[0];
  if (fallbackFrom !== undefined && fallbackTo !== undefined) {
    next[fallbackFrom] = null;
    next[fallbackTo] = "bot";
  }
  return next;
}

/**
 * Creates a fresh empty 3x3 straight-line alignment duel board.
 *
 * Example:
 * ```ts
 * const state = createInitialDuel();
 * ```
 */
export function createInitialDuel(): DuelState {
  return {
    cells: [null, null, null, null, null, null, null, null, null],
    status: "playing",
    selectedIndex: null,
    winningLine: null,
    moves: 0,
  };
}

/**
 * Applies a player interaction on cell `index`.
 * - Placement phase (< 3 player markers): clicking an empty cell places a marker.
 * - Shift phase (3 player markers): click one of your markers to select it,
 *   then click an empty cell to move it.
 * Immediately triggers the local bot response unless the player wins.
 *
 * Example:
 * ```ts
 * const next = playDuelCell(createInitialDuel(), 4);
 * ```
 */
export function playDuelCell(state: DuelState, index: number): DuelState {
  if (state.status !== "playing" || !Number.isInteger(index) || index < 0 || index >= 9) {
    return state;
  }

  const playerCount = countPieces(state.cells, "player");
  const clicked = state.cells[index];

  if (playerCount < MAX_PIECES_PER_SIDE) {
    if (clicked !== null) {
      return state;
    }
    const afterPlayer = [...state.cells];
    afterPlayer[index] = "player";
    const playerWin = findWinningLine(afterPlayer, "player");
    if (playerWin !== null) {
      return {
        cells: afterPlayer,
        status: "player_won",
        selectedIndex: null,
        winningLine: playerWin,
        moves: state.moves + 1,
      };
    }

    const afterBot = applyBotTurn(afterPlayer);
    const botWin = findWinningLine(afterBot, "bot");
    return {
      cells: afterBot,
      status: botWin !== null ? "bot_won" : "playing",
      selectedIndex: null,
      winningLine: botWin,
      moves: state.moves + 1,
    };
  }

  // Shift phase: 3 player markers already on the board.
  if (clicked === "player") {
    return {
      ...state,
      selectedIndex: state.selectedIndex === index ? null : index,
    };
  }
  if (clicked !== null || state.selectedIndex === null) {
    return state;
  }

  const afterPlayer = [...state.cells];
  afterPlayer[state.selectedIndex] = null;
  afterPlayer[index] = "player";
  const playerWin = findWinningLine(afterPlayer, "player");
  if (playerWin !== null) {
    return {
      cells: afterPlayer,
      status: "player_won",
      selectedIndex: null,
      winningLine: playerWin,
      moves: state.moves + 1,
    };
  }

  const afterBot = applyBotTurn(afterPlayer);
  const botWin = findWinningLine(afterBot, "bot");
  return {
    cells: afterBot,
    status: botWin !== null ? "bot_won" : "playing",
    selectedIndex: null,
    winningLine: botWin,
    moves: state.moves + 1,
  };
}
