import {
  findDoubleDollarMathClose,
  findInlineCodeClose,
  findSingleDollarMathClose,
} from "./inline.js";

export function splitTableCells(line: string): string[] {
  const trimmed = line.trim();
  const segments: string[] = [];
  let current = "";
  let segmentStart = 0;
  let endedWithPipe = false;

  let noParenMathClose = false;
  let noDoubleDollarClose = false;
  let noSingleDollarClose = false;
  let noCodeClose = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i] ?? "";
    if (ch === "\\" && trimmed[i + 1] === "(") {
      if (!noParenMathClose) {
        const close = trimmed.indexOf("\\)", i + 2);
        if (close === -1) {
          noParenMathClose = true;
        } else if (close > i + 2) {
          i = close + 1;
          endedWithPipe = false;
          continue;
        }
      }
      endedWithPipe = false;
      continue;
    }
    if (ch === "\\" && trimmed[i + 1] === "|") {
      current += `${trimmed.slice(segmentStart, i)}|`;
      i += 1;
      segmentStart = i + 1;
      endedWithPipe = false;
      continue;
    }
    if (ch === "$" && trimmed[i - 1] !== "\\") {
      if (trimmed[i + 1] === "$") {
        if (!noDoubleDollarClose) {
          const close = findDoubleDollarMathClose(trimmed, i);
          if (close === -2) {
            noDoubleDollarClose = true;
          } else if (close > i + 2) {
            i = close + 1;
            endedWithPipe = false;
            continue;
          }
        }
        i += 1;
        endedWithPipe = false;
        continue;
      }
      if (!noSingleDollarClose) {
        const close = findSingleDollarMathClose(trimmed, i);
        if (close === -2) {
          noSingleDollarClose = true;
        } else if (close > i + 1) {
          i = close;
          endedWithPipe = false;
          continue;
        }
      }
      endedWithPipe = false;
      continue;
    }
    if (ch === "`") {
      if (!noCodeClose) {
        const close = findInlineCodeClose(trimmed, i);
        if (close === -2) {
          noCodeClose = true;
        } else if (close > i + 1) {
          i = close;
          endedWithPipe = false;
          continue;
        }
      }
      endedWithPipe = false;
      continue;
    }
    if (ch === "|") {
      const slice = trimmed.slice(segmentStart, i);
      segments.push(current.length === 0 ? slice : `${current}${slice}`);
      current = "";
      segmentStart = i + 1;
      endedWithPipe = true;
      continue;
    }
    endedWithPipe = false;
  }
  const tail = trimmed.slice(segmentStart);
  segments.push(current.length === 0 ? tail : `${current}${tail}`);

  const startIdx = trimmed.startsWith("|") && segments[0] === "" ? 1 : 0;
  const endIdx =
    endedWithPipe && segments.length > startIdx && segments[segments.length - 1] === ""
      ? segments.length - 1
      : segments.length;

  return segments.slice(startIdx, endIdx).map((cell) => cell.trim());
}

export function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  const cells = splitTableCells(trimmed);
  return cells.length > 0 && cells.every((cell) => /^:?-{1,}:?$/.test(cell));
}
