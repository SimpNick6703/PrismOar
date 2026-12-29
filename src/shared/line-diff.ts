import {
  appendDpMiddleRows,
  appendLinearFallbackRows,
  appendOpsAsRows,
  MAX_DP_CELLS,
  tryBoundedMyersDiff,
} from "./line-diff-algorithms.js";

export { MAX_LCS_CELLS } from "./line-diff-algorithms.js";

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

  // Trim matching leading and trailing lines before running LCS/Myers.
  let prefixLen = 0;
  while (prefixLen < m && prefixLen < n && leftLines[prefixLen] === rightLines[prefixLen]) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < m - prefixLen &&
    suffixLen < n - prefixLen &&
    leftLines[m - 1 - suffixLen] === rightLines[n - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const rows: SplitDiffRow[] = [];
  for (let k = 0; k < prefixLen; k += 1) {
    const text = leftLines[k] ?? "";
    rows.push({
      kind: "equal",
      leftLine: k + 1,
      rightLine: k + 1,
      leftText: text,
      rightText: text,
    });
  }

  const midM = m - prefixLen - suffixLen;
  const midN = n - prefixLen - suffixLen;
  let changedCount = 0;

  if (midM === 0 && midN > 0) {
    for (let j = 0; j < midN; j += 1) {
      changedCount += 1;
      rows.push({
        kind: "add",
        leftLine: null,
        rightLine: prefixLen + j + 1,
        leftText: "",
        rightText: rightLines[prefixLen + j] ?? "",
      });
    }
  } else if (midN === 0 && midM > 0) {
    for (let i = 0; i < midM; i += 1) {
      changedCount += 1;
      rows.push({
        kind: "remove",
        leftLine: prefixLen + i + 1,
        rightLine: null,
        leftText: leftLines[prefixLen + i] ?? "",
        rightText: "",
      });
    }
  } else if (midM > 0 && midN > 0) {
    if (midM * midN <= MAX_DP_CELLS) {
      changedCount += appendDpMiddleRows(rows, leftLines, rightLines, prefixLen, midM, midN);
    } else {
      const myersOps = tryBoundedMyersDiff(leftLines, rightLines, prefixLen, midM, midN);
      if (myersOps !== null) {
        changedCount += appendOpsAsRows(rows, myersOps, leftLines, rightLines, prefixLen);
      } else {
        changedCount += appendLinearFallbackRows(rows, leftLines, rightLines, prefixLen, midM, midN);
      }
    }
  }

  const leftSuffixStart = m - suffixLen;
  const rightSuffixStart = n - suffixLen;
  for (let k = 0; k < suffixLen; k += 1) {
    const text = leftLines[leftSuffixStart + k] ?? "";
    rows.push({
      kind: "equal",
      leftLine: leftSuffixStart + k + 1,
      rightLine: rightSuffixStart + k + 1,
      leftText: text,
      rightText: text,
    });
  }

  return { rows, changedCount };
}

function foldUnchangedRows(
  rows: readonly SplitDiffRow[],
  contextLines: number,
): readonly SplitDiffRow[] {
  const visible = new Array<boolean>(rows.length).fill(false);
  const ctx = Number.isFinite(contextLines) ? Math.max(0, Math.floor(contextLines)) : 0;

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
