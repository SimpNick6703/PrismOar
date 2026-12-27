export type DuelOwner = "player" | "bot";
export type DuelCell = DuelOwner | null;
export type DuelStatus = "playing" | "player_won" | "bot_won";

export interface DuelMove {
  readonly from: number;
  readonly to: number;
}

export interface DuelScore {
  readonly player: number;
  readonly bot: number;
}

export interface DuelState {
  readonly cells: readonly DuelCell[];
  readonly status: DuelStatus;
  readonly selectedIndex: number | null;
  readonly winningLine: readonly [number, number, number] | null;
  readonly moves: number;
  readonly score: DuelScore;
}

export interface DuelCellA11y {
  readonly ariaLabel: string;
  readonly ariaPressed: boolean | undefined;
}

/**
 * Computes the accessible label and toggle pressed state for a 3x3 duel cell.
 * Prefixes the accessible name with the visible marker (`X`, `O`, or `+`) so
 * speech control and screen readers satisfy WCAG 2.2 SC 2.5.3 Label in Name
 * and SC 4.1.2 Name, Role, Value.
 *
 * Example:
 * ```ts
 * describeDuelCell(4, "player", true, false, false);
 * // { ariaLabel: "X, Cell 5, player, selected", ariaPressed: true }
 * ```
 */
export function describeDuelCell(
  index: number,
  owner: DuelCell,
  isSelected: boolean,
  isValidTarget: boolean,
  isWin: boolean,
): DuelCellA11y {
  const marker = owner === "player" ? "X" : owner === "bot" ? "O" : isValidTarget ? "+" : null;
  const base = owner ?? (isValidTarget ? "valid move" : "empty");
  const parts: string[] = [];
  if (marker !== null) {
    parts.push(marker);
  }
  parts.push(`Cell ${index + 1}`, base);
  if (isSelected) {
    parts.push("selected");
  }
  if (isWin) {
    parts.push("winning line");
  }
  return {
    ariaLabel: parts.join(", "),
    ariaPressed: owner === "player" ? isSelected : undefined,
  };
}

const CENTER_INDEX = 4;

// Only straight lines passing through the center cell (4) count as wins.
const CENTER_WIN_LINES: readonly (readonly [number, number, number])[] = [
  [0, 4, 8],
  [2, 4, 6],
  [1, 4, 7],
  [3, 4, 5],
];

/**
 * Returns all connected neighbor cell indices on the 3x3 board.
 * Orthogonal neighbors are always connected; diagonal connections exist only
 * when moving to or from the center cell (4).
 *
 * Example:
 * ```ts
 * getAdjacentCells(0); // [1, 3, 4]
 * getAdjacentCells(5); // [2, 4, 8]
 * ```
 */
export function getAdjacentCells(index: number): readonly number[] {
  if (!Number.isInteger(index) || index < 0 || index >= 9) {
    return [];
  }
  const row = Math.floor(index / 3);
  const col = index % 3;
  const neighbors: number[] = [];

  for (let candidate = 0; candidate < 9; candidate += 1) {
    if (candidate === index) {
      continue;
    }
    const cRow = Math.floor(candidate / 3);
    const cCol = candidate % 3;
    const dr = Math.abs(row - cRow);
    const dc = Math.abs(col - cCol);
    const isOrthogonal = dr + dc === 1;
    const isCenterDiagonal = dr === 1 && dc === 1 && (index === CENTER_INDEX || candidate === CENTER_INDEX);
    if (isOrthogonal || isCenterDiagonal) {
      neighbors.push(candidate);
    }
  }

  return neighbors;
}

/**
 * Finds the winning straight line through the center for `owner`, or null.
 * Outer rows and columns do not qualify as wins.
 *
 * Example:
 * ```ts
 * findWinningLine(["player", null, null, null, "player", null, null, null, "player"], "player");
 * // [0, 4, 8]
 * ```
 */
export function findWinningLine(
  cells: readonly DuelCell[],
  owner: DuelOwner,
): readonly [number, number, number] | null {
  if (cells.length !== 9) {
    return null;
  }
  for (const line of CENTER_WIN_LINES) {
    const [a, b, c] = line;
    if (cells[a] === owner && cells[b] === owner && cells[c] === owner) {
      return line;
    }
  }
  return null;
}

/**
 * Lists all legal adjacent moves for `owner` from the current board state.
 *
 * Example:
 * ```ts
 * const moves = getLegalMoves(state.cells, "player");
 * ```
 */
export function getLegalMoves(cells: readonly DuelCell[], owner: DuelOwner): readonly DuelMove[] {
  const moves: DuelMove[] = [];
  for (let from = 0; from < cells.length; from += 1) {
    if (cells[from] !== owner) {
      continue;
    }
    for (const to of getAdjacentCells(from)) {
      if (cells[to] === null) {
        moves.push({ from, to });
      }
    }
  }
  return moves;
}

function applyMove(cells: readonly DuelCell[], move: DuelMove, owner: DuelOwner): DuelCell[] {
  const next = [...cells];
  next[move.from] = null;
  next[move.to] = owner;
  return next;
}

function hasImmediateWin(cells: readonly DuelCell[], owner: DuelOwner): boolean {
  return getLegalMoves(cells, owner).some(
    (move) => findWinningLine(applyMove(cells, move, owner), owner) !== null,
  );
}

function countOpenThreats(cells: readonly DuelCell[], owner: DuelOwner): number {
  const opponent: DuelOwner = owner === "bot" ? "player" : "bot";
  let threats = 0;
  for (const [a, b, c] of CENTER_WIN_LINES) {
    const vals = [cells[a], cells[b], cells[c]];
    const owned = vals.filter((v) => v === owner).length;
    const blocked = vals.some((v) => v === opponent);
    if (owned === 2 && !blocked) {
      threats += 1;
    }
  }
  return threats;
}

function evaluateBotBoard(
  boardAfter: readonly DuelCell[],
  playerHadThreatBefore: boolean,
): number {
  if (findWinningLine(boardAfter, "bot") !== null) {
    return 1000;
  }

  let score = 0;
  const playerCanWinNow = hasImmediateWin(boardAfter, "player");
  if (playerCanWinNow) {
    score -= 600;
  } else if (playerHadThreatBefore) {
    score += 350;
  }

  if (boardAfter[CENTER_INDEX] === "bot") {
    score += 120;
  } else if (boardAfter[CENTER_INDEX] === "player") {
    score -= 90;
  }

  score += countOpenThreats(boardAfter, "bot") * 60;
  score -= countOpenThreats(boardAfter, "player") * 50;

  const botMobility = getLegalMoves(boardAfter, "bot").length;
  const playerMobility = getLegalMoves(boardAfter, "player").length;
  score += (botMobility - playerMobility) * 5;

  return score;
}

/**
 * Selects the highest-scoring legal adjacent move for the bot using pure
 * board heuristics (immediate win, threat blocking, center control, threats,
 * and mobility).
 *
 * Example:
 * ```ts
 * const move = chooseBestBotMove(board);
 * ```
 */
export function chooseBestBotMove(cells: readonly DuelCell[]): DuelMove | null {
  const legal = getLegalMoves(cells, "bot");
  if (legal.length === 0) {
    return null;
  }

  const playerHadThreatBefore = hasImmediateWin(cells, "player");
  let bestMove = legal[0] ?? null;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (const move of legal) {
    const after = applyMove(cells, move, "bot");
    const score = evaluateBotBoard(after, playerHadThreatBefore);
    if (score > bestScore) {
      bestScore = score;
      bestMove = move;
    }
  }

  return bestMove;
}

function generateStartingCells(): readonly DuelCell[] {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const indices = [0, 1, 2, 3, 4, 5, 6, 7, 8];
    for (let i = indices.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      const current = indices[i];
      const swapVal = indices[j];
      if (current !== undefined && swapVal !== undefined) {
        indices[i] = swapVal;
        indices[j] = current;
      }
    }
    const board: DuelCell[] = [null, null, null, null, null, null, null, null, null];
    for (const idx of indices.slice(0, 3)) {
      board[idx] = "player";
    }
    for (const idx of indices.slice(3, 6)) {
      board[idx] = "bot";
    }
    if (
      findWinningLine(board, "player") === null &&
      findWinningLine(board, "bot") === null
    ) {
      return board;
    }
  }

  return ["player", null, "player", null, null, "player", "bot", "bot", "bot"];
}

/**
 * Creates a randomized 3-vs-3 starting board with no pre-existing center win.
 * Preserves cumulative score when starting a new round.
 *
 * Example:
 * ```ts
 * const nextRound = createInitialDuel(prevState.score);
 * ```
 */
export function createInitialDuel(
  score: DuelScore = { player: 0, bot: 0 },
): DuelState {
  return {
    cells: generateStartingCells(),
    status: "playing",
    selectedIndex: null,
    winningLine: null,
    moves: 0,
    score,
  };
}

/**
 * Handles player selection and strictly adjacent movement on the 3x3 board.
 * After a valid player move that does not end the round, the heuristic bot
 * responds with its best legal adjacent move.
 *
 * Example:
 * ```ts
 * const after = playDuelCell(state, 4);
 * ```
 */
export function playDuelCell(state: DuelState, index: number): DuelState {
  if (state.status !== "playing" || !Number.isInteger(index) || index < 0 || index >= 9) {
    return state;
  }

  const clicked = state.cells[index];
  if (clicked === "player") {
    return {
      ...state,
      selectedIndex: state.selectedIndex === index ? null : index,
    };
  }

  if (clicked !== null || state.selectedIndex === null) {
    return state;
  }

  const validTargets = getAdjacentCells(state.selectedIndex);
  if (!validTargets.includes(index)) {
    return state;
  }

  const afterPlayer = applyMove(state.cells, { from: state.selectedIndex, to: index }, "player");
  const playerWin = findWinningLine(afterPlayer, "player");
  if (playerWin !== null) {
    return {
      cells: afterPlayer,
      status: "player_won",
      selectedIndex: null,
      winningLine: playerWin,
      moves: state.moves + 1,
      score: { player: state.score.player + 1, bot: state.score.bot },
    };
  }

  const botMove = chooseBestBotMove(afterPlayer);
  if (botMove === null) {
    return {
      ...state,
      cells: afterPlayer,
      selectedIndex: null,
      moves: state.moves + 1,
    };
  }

  const afterBot = applyMove(afterPlayer, botMove, "bot");
  const botWin = findWinningLine(afterBot, "bot");
  return {
    cells: afterBot,
    status: botWin !== null ? "bot_won" : "playing",
    selectedIndex: null,
    winningLine: botWin,
    moves: state.moves + 1,
    score:
      botWin !== null
        ? { player: state.score.player, bot: state.score.bot + 1 }
        : state.score,
  };
}
