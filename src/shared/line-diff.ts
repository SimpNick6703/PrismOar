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
  const maxLen = Math.max(leftLines.length, rightLines.length);
  const rows: SplitDiffRow[] = [];
  let changedCount = 0;

  for (let i = 0; i < maxLen; i += 1) {
    const leftText = leftLines[i];
    const rightText = rightLines[i];

    if (leftText !== undefined && rightText !== undefined) {
      if (leftText === rightText) {
        rows.push({
          kind: "equal",
          leftLine: i + 1,
          rightLine: i + 1,
          leftText,
          rightText,
        });
      } else {
        changedCount += 1;
        rows.push({
          kind: "change",
          leftLine: i + 1,
          rightLine: i + 1,
          leftText,
          rightText,
        });
      }
    } else if (leftText !== undefined) {
      changedCount += 1;
      rows.push({
        kind: "remove",
        leftLine: i + 1,
        rightLine: null,
        leftText,
        rightText: "",
      });
    } else if (rightText !== undefined) {
      changedCount += 1;
      rows.push({
        kind: "add",
        leftLine: null,
        rightLine: i + 1,
        leftText: "",
        rightText,
      });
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
