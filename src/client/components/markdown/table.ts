import {
  findDoubleDollarMathClose,
  findInlineCodeClose,
  findSingleDollarMathClose,
} from "./inline.js";

export function splitTableCells(line: string): string[] {
  const trimmed = line.trim();
  const segments: string[] = [];
  let current = "";
  let endedWithPipe = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i] ?? "";
    if (ch === "\\" && trimmed[i + 1] === "(") {
      const close = trimmed.indexOf("\\)", i + 2);
      if (close > i + 2) {
        current += trimmed.slice(i, close + 2);
        i = close + 1;
        endedWithPipe = false;
        continue;
      }
    }
    if (ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
      endedWithPipe = false;
      continue;
    }
    if (ch === "$" && trimmed[i - 1] !== "\\") {
      if (trimmed[i + 1] === "$") {
        const close = findDoubleDollarMathClose(trimmed, i);
        if (close > i + 2) {
          current += trimmed.slice(i, close + 2);
          i = close + 1;
          endedWithPipe = false;
          continue;
        }
      } else {
        const close = findSingleDollarMathClose(trimmed, i);
        if (close > i + 1) {
          current += trimmed.slice(i, close + 1);
          i = close;
          endedWithPipe = false;
          continue;
        }
      }
    }
    if (ch === "`") {
      const close = findInlineCodeClose(trimmed, i);
      if (close > i + 1) {
        current += trimmed.slice(i, close + 1);
        i = close;
        endedWithPipe = false;
        continue;
      }
    }
    if (ch === "|") {
      segments.push(current);
      current = "";
      endedWithPipe = true;
      continue;
    }
    current += ch;
    endedWithPipe = false;
  }
  segments.push(current);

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
