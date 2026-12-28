import type { SplitDiffRow } from "./line-diff.js";

export const MAX_DP_CELLS = 250_000;
export const MAX_LCS_CELLS = MAX_DP_CELLS;
const MAX_MYERS_D = 384;

export type EditOp = "equal" | "remove" | "add";

export function appendLinearFallbackRows(
  rows: SplitDiffRow[],
  leftLines: readonly string[],
  rightLines: readonly string[],
  prefixLen: number,
  midM: number,
  midN: number,
): number {
  let changedCount = 0;
  const shared = Math.min(midM, midN);
  for (let k = 0; k < shared; k += 1) {
    const leftText = leftLines[prefixLen + k] ?? "";
    const rightText = rightLines[prefixLen + k] ?? "";
    if (leftText === rightText) {
      rows.push({
        kind: "equal",
        leftLine: prefixLen + k + 1,
        rightLine: prefixLen + k + 1,
        leftText,
        rightText,
      });
    } else {
      changedCount += 1;
      rows.push({
        kind: "change",
        leftLine: prefixLen + k + 1,
        rightLine: prefixLen + k + 1,
        leftText,
        rightText,
      });
    }
  }
  for (let k = shared; k < midM; k += 1) {
    changedCount += 1;
    rows.push({
      kind: "remove",
      leftLine: prefixLen + k + 1,
      rightLine: null,
      leftText: leftLines[prefixLen + k] ?? "",
      rightText: "",
    });
  }
  for (let k = shared; k < midN; k += 1) {
    changedCount += 1;
    rows.push({
      kind: "add",
      leftLine: null,
      rightLine: prefixLen + k + 1,
      leftText: "",
      rightText: rightLines[prefixLen + k] ?? "",
    });
  }
  return changedCount;
}

export function appendOpsAsRows(
  rows: SplitDiffRow[],
  ops: readonly EditOp[],
  leftLines: readonly string[],
  rightLines: readonly string[],
  prefixLen: number,
): number {
  let li = 0;
  let ri = 0;
  let idx = 0;
  let changedCount = 0;

  while (idx < ops.length) {
    const op = ops[idx];
    if (op === "equal") {
      const text = leftLines[prefixLen + li] ?? "";
      rows.push({
        kind: "equal",
        leftLine: prefixLen + li + 1,
        rightLine: prefixLen + ri + 1,
        leftText: text,
        rightText: text,
      });
      li += 1;
      ri += 1;
      idx += 1;
      continue;
    }

    // Collect contiguous non-equal ops and pair removes with adds into "change" rows.
    const removedIndices: number[] = [];
    const addedIndices: number[] = [];
    while (idx < ops.length && ops[idx] !== "equal") {
      if (ops[idx] === "remove") {
        removedIndices.push(li);
        li += 1;
      } else {
        addedIndices.push(ri);
        ri += 1;
      }
      idx += 1;
    }

    const paired = Math.min(removedIndices.length, addedIndices.length);
    for (let k = 0; k < paired; k += 1) {
      const lIdx = removedIndices[k];
      const rIdx = addedIndices[k];
      if (lIdx === undefined || rIdx === undefined) {
        continue;
      }
      changedCount += 1;
      rows.push({
        kind: "change",
        leftLine: prefixLen + lIdx + 1,
        rightLine: prefixLen + rIdx + 1,
        leftText: leftLines[prefixLen + lIdx] ?? "",
        rightText: rightLines[prefixLen + rIdx] ?? "",
      });
    }
    for (let k = paired; k < removedIndices.length; k += 1) {
      const lIdx = removedIndices[k];
      if (lIdx === undefined) {
        continue;
      }
      changedCount += 1;
      rows.push({
        kind: "remove",
        leftLine: prefixLen + lIdx + 1,
        rightLine: null,
        leftText: leftLines[prefixLen + lIdx] ?? "",
        rightText: "",
      });
    }
    for (let k = paired; k < addedIndices.length; k += 1) {
      const rIdx = addedIndices[k];
      if (rIdx === undefined) {
        continue;
      }
      changedCount += 1;
      rows.push({
        kind: "add",
        leftLine: null,
        rightLine: prefixLen + rIdx + 1,
        leftText: "",
        rightText: rightLines[prefixLen + rIdx] ?? "",
      });
    }
  }

  return changedCount;
}

export function tryBoundedMyersDiff(
  leftLines: readonly string[],
  rightLines: readonly string[],
  prefixLen: number,
  midM: number,
  midN: number,
): readonly EditOp[] | null {
  const maxD = Math.min(MAX_MYERS_D, midM + midN);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  const trace: Int32Array[] = [];

  for (let d = 0; d <= maxD; d += 1) {
    // Store only the active slice [-d, d] of v for backtracking.
    const snapshot = new Int32Array(2 * d + 1);
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0))) {
        x = v[offset + k + 1] ?? 0;
      } else {
        x = (v[offset + k - 1] ?? 0) + 1;
      }
      let y = x - k;
      while (
        x < midM &&
        y < midN &&
        leftLines[prefixLen + x] === rightLines[prefixLen + y]
      ) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      snapshot[k + d] = x;

      if (x >= midM && y >= midN) {
        trace.push(snapshot);
        // Backtrack edit script from (midM, midN) to (0, 0).
        const opsReversed: EditOp[] = [];
        let bx = midM;
        let by = midN;
        for (let step = d; step > 0; step -= 1) {
          const prevSnap = trace[step - 1];
          if (prevSnap === undefined) {
            return null;
          }
          const prevD = step - 1;
          const bk = bx - by;
          let prevK: number;
          const leftVal = bk - 1 >= -prevD ? (prevSnap[bk - 1 + prevD] ?? -1) : -1;
          const rightVal = bk + 1 <= prevD ? (prevSnap[bk + 1 + prevD] ?? -1) : -1;
          if (bk === -step || (bk !== step && leftVal < rightVal)) {
            prevK = bk + 1;
          } else {
            prevK = bk - 1;
          }
          const prevX = prevSnap[prevK + prevD] ?? 0;
          const prevY = prevX - prevK;

          while (bx > prevX && by > prevY) {
            opsReversed.push("equal");
            bx -= 1;
            by -= 1;
          }
          if (bx === prevX) {
            opsReversed.push("add");
            by -= 1;
          } else {
            opsReversed.push("remove");
            bx -= 1;
          }
        }
        while (bx > 0 && by > 0) {
          opsReversed.push("equal");
          bx -= 1;
          by -= 1;
        }
        opsReversed.reverse();
        return opsReversed;
      }
    }
    trace.push(snapshot);
  }

  return null;
}

export function appendDpMiddleRows(
  rows: SplitDiffRow[],
  leftLines: readonly string[],
  rightLines: readonly string[],
  prefixLen: number,
  midM: number,
  midN: number,
): number {
  const stride = midN + 1;
  const dp = new Uint32Array((midM + 1) * stride);

  for (let i = midM - 1; i >= 0; i -= 1) {
    const rowOffset = i * stride;
    const nextRowOffset = (i + 1) * stride;
    const leftVal = leftLines[prefixLen + i];
    for (let j = midN - 1; j >= 0; j -= 1) {
      if (leftVal === rightLines[prefixLen + j]) {
        dp[rowOffset + j] = (dp[nextRowOffset + j + 1] ?? 0) + 1;
      } else {
        const down = dp[nextRowOffset + j] ?? 0;
        const right = dp[rowOffset + j + 1] ?? 0;
        dp[rowOffset + j] = down >= right ? down : right;
      }
    }
  }

  let i = 0;
  let j = 0;
  let changedCount = 0;

  while (i < midM || j < midN) {
    const leftText = i < midM ? leftLines[prefixLen + i] : undefined;
    const rightText = j < midN ? rightLines[prefixLen + j] : undefined;

    if (leftText !== undefined && rightText !== undefined && leftText === rightText) {
      rows.push({
        kind: "equal",
        leftLine: prefixLen + i + 1,
        rightLine: prefixLen + j + 1,
        leftText,
        rightText,
      });
      i += 1;
      j += 1;
      continue;
    }

    const down = i < midM ? (dp[(i + 1) * stride + j] ?? 0) : -1;
    const right = j < midN ? (dp[i * stride + j + 1] ?? 0) : -1;
    const diag = i < midM && j < midN ? (dp[(i + 1) * stride + j + 1] ?? 0) : -1;

    if (leftText !== undefined && rightText !== undefined && down === right && diag === down) {
      changedCount += 1;
      rows.push({
        kind: "change",
        leftLine: prefixLen + i + 1,
        rightLine: prefixLen + j + 1,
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
        rightLine: prefixLen + j + 1,
        leftText: "",
        rightText,
      });
      j += 1;
    } else if (leftText !== undefined) {
      changedCount += 1;
      rows.push({
        kind: "remove",
        leftLine: prefixLen + i + 1,
        rightLine: null,
        leftText,
        rightText: "",
      });
      i += 1;
    }
  }

  return changedCount;
}
