export type DiffRowKind = "equal" | "add" | "remove" | "change" | "collapsed";

export interface SplitDiffRow {
  readonly kind: DiffRowKind;
  readonly leftLine: number | null;
  readonly rightLine: number | null;
  readonly leftText: string;
  readonly rightText: string;
  readonly hiddenCount?: number;
}

export interface SplitDiffOptions {
  readonly hideUnchanged: boolean;
  readonly contextLines: number;
}

export interface SplitDiffResult {
  readonly rows: readonly SplitDiffRow[];
  readonly changedCount: number;
}

function splitNormalizedLines(text: string): readonly string[] {
  if (text.length === 0) {
    return [];
  }
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  return trimmed.length === 0 ? [] : trimmed.split("\n");
}

function buildRawRows(
  leftLines: readonly string[],
  rightLines: readonly string[],
): { readonly rows: readonly SplitDiffRow[]; readonly changedCount: number } {
  const m = leftLines.length;
  const n = rightLines.length;

  // Classic LCS DP table so mid-file insertions/deletions do not shift downstream lines.
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    const leftVal = leftLines[i];
    for (let j = n - 1; j >= 0; j -= 1) {
      if (leftVal === rightLines[j]) {
        row[j] = (nextRow[j + 1] ?? 0) + 1;
      } else {
        const down = nextRow[j] ?? 0;
        const right = row[j + 1] ?? 0;
        row[j] = down >= right ? down : right;
      }
    }
  }

  const rows: SplitDiffRow[] = [];
  let i = 0;
  let j = 0;
  let changedCount = 0;

  while (i < m || j < n) {
    const leftText = i < m ? leftLines[i] : undefined;
    const rightText = j < n ? rightLines[j] : undefined;

    if (leftText !== undefined && rightText !== undefined && leftText === rightText) {
      rows.push({
        kind: "equal",
        leftLine: i + 1,
        rightLine: j + 1,
        leftText,
        rightText,
      });
      i += 1;
      j += 1;
      continue;
    }

    const down = i < m ? (dp[i + 1]?.[j] ?? 0) : -1;
    const right = j < n ? (dp[i]?.[j + 1] ?? 0) : -1;

    if (leftText !== undefined && rightText !== undefined && down === right && (dp[i + 1]?.[j + 1] ?? 0) === down) {
      changedCount += 1;
      rows.push({
        kind: "change",
        leftLine: i + 1,
        rightLine: j + 1,
        leftText,
        rightText,
      });
      i += 1;
      j += 1;
    } else if (rightText !== undefined && (leftText === undefined || right > down)) {
      changedCount += 1;
      rows.push({
        kind: "add",
        leftLine: null,
        rightLine: j + 1,
        leftText: "",
        rightText,
      });
      j += 1;
    } else if (leftText !== undefined) {
      changedCount += 1;
      rows.push({
        kind: "remove",
        leftLine: i + 1,
        rightLine: null,
        leftText,
        rightText: "",
      });
      i += 1;
    }
  }

  return { rows, changedCount };
}

function foldUnchangedRows(
  rows: readonly SplitDiffRow[],
  contextLines: number,
): readonly SplitDiffRow[] {
  const visible = new Array<boolean>(rows.length).fill(false);
  const ctx = Math.max(0, contextLines);

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row === undefined || row.kind === "equal") {
      continue;
    }
    const start = Math.max(0, i - ctx);
    const end = Math.min(rows.length - 1, i + ctx);
    for (let j = start; j <= end; j += 1) {
      visible[j] = true;
    }
  }

  const folded: SplitDiffRow[] = [];
  let hiddenRun = 0;

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row === undefined) {
      continue;
    }
    if (visible[i]) {
      if (hiddenRun > 0) {
        folded.push({
          kind: "collapsed",
          leftLine: null,
          rightLine: null,
          leftText: "",
          rightText: "",
          hiddenCount: hiddenRun,
        });
        hiddenRun = 0;
      }
      folded.push(row);
    } else {
      hiddenRun += 1;
    }
  }

  if (hiddenRun > 0) {
    folded.push({
      kind: "collapsed",
      leftLine: null,
      rightLine: null,
      leftText: "",
      rightText: "",
      hiddenCount: hiddenRun,
    });
  }

  return folded;
}

/**
 * Computes a client-side side-by-side line diff with optional folding of
 * unchanged stretches (GitHub-style context window).
 *
 * Example:
 * ```ts
 * const diff = computeSplitDiff(oldMd, newMd, { hideUnchanged: true, contextLines: 3 });
 * ```
 */
export function computeSplitDiff(
  leftText: string,
  rightText: string,
  options: SplitDiffOptions,
): SplitDiffResult {
  const leftLines = splitNormalizedLines(leftText);
  const rightLines = splitNormalizedLines(rightText);
  const raw = buildRawRows(leftLines, rightLines);

  if (!options.hideUnchanged || raw.rows.length === 0) {
    return raw;
  }

  return {
    rows: foldUnchangedRows(raw.rows, options.contextLines),
    changedCount: raw.changedCount,
  };
}
