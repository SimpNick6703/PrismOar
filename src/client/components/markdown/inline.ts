import { MAX_INLINE_DEPTH, type InlineNode } from "./types.js";

const isAsciiWhitespace = (code: number): boolean => code === 32 || (code >= 9 && code <= 13);
const isAsciiDigit = (code: number): boolean => code >= 48 && code <= 57;
const isAsciiAlnum = (code: number): boolean =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

const INVALID_MATH_TRAILING = "([{,;:—–\"";

export function findInlineCodeClose(line: string, openPos: number): number {
  const close = line.indexOf("`", openPos + 1);
  if (close === -1) return -2;
  if (close <= openPos + 1) return -1;
  return close;
}

export function findDoubleDollarMathClose(line: string, openPos: number): number {
  let close = line.indexOf("$$", openPos + 2);
  while (close !== -1 && line[close - 1] === "\\") {
    close = line.indexOf("$$", close + 2);
  }
  if (close === -1) return -2;
  if (close <= openPos + 2) return -1;
  const inner = line.slice(openPos + 2, close);
  if (inner.trim().length === 0 || inner.includes("`")) return -1;
  return close;
}

export function findSingleDollarMathClose(line: string, openPos: number): number {
  if (openPos + 1 >= line.length || isAsciiWhitespace(line.charCodeAt(openPos + 1))) {
    return -1;
  }
  let close = line.indexOf("$", openPos + 1);
  while (close !== -1 && line[close - 1] === "\\") {
    close = line.indexOf("$", close + 1);
  }
  if (close === -1) return -2;
  if (
    close <= openPos + 1 ||
    isAsciiWhitespace(line.charCodeAt(close - 1)) ||
    (close + 1 < line.length && isAsciiDigit(line.charCodeAt(close + 1)))
  ) {
    return -1;
  }
  const inner = line.slice(openPos + 1, close);
  if (inner.includes("`")) return -1;

  const lastChar = inner[inner.length - 1] ?? "";
  const prevChar = inner[inner.length - 2] ?? "";
  if (prevChar !== "\\" && INVALID_MATH_TRAILING.includes(lastChar)) {
    return -1;
  }

  const currencyMatch = /^\d+(?:,\d{3})*(?:\.\d+)?(?=[)\]"'.,;:!?/—–]|\s)/.exec(inner);
  if (currencyMatch !== null) {
    const afterNum = inner.slice(currencyMatch[0].length);
    const firstAfter = afterNum[0] ?? "";
    if (")]\"';:!?—–".includes(firstAfter)) {
      return -1;
    }
    const trimmedAfter = afterNum.trim();
    if (trimmedAfter.length === 1 && "/+-".includes(trimmedAfter)) {
      return -1;
    }
  }

  return close;
}

function findBoldItalicClose(line: string, openPos: number): number {
  let idx = openPos + 3;
  while (idx < line.length) {
    if (line[idx] === "`") {
      const codeClose = findInlineCodeClose(line, idx);
      if (codeClose > idx + 1) {
        idx = codeClose + 1;
        continue;
      }
      idx += 1;
      continue;
    }
    if (
      line[idx] === "*" &&
      line[idx + 1] === "*" &&
      line[idx + 2] === "*" &&
      line[idx - 1] !== "*" &&
      line[idx + 3] !== "*" &&
      idx > openPos + 3
    ) {
      return idx;
    }
    idx += 1;
  }
  return -1;
}

function findBoldClose(line: string, openPos: number): number {
  let idx = openPos + 2;
  while (idx < line.length) {
    if (line[idx] === "`") {
      const codeClose = findInlineCodeClose(line, idx);
      if (codeClose > idx + 1) {
        idx = codeClose + 1;
        continue;
      }
      idx += 1;
      continue;
    }
    if (line[idx] === "*" && line[idx + 1] === "*") {
      return idx;
    }
    idx += 1;
  }
  return -1;
}

function findItalicClose(line: string, openPos: number): number {
  let idx = openPos + 1;
  while (idx < line.length) {
    if (line[idx] === "`") {
      const codeClose = findInlineCodeClose(line, idx);
      if (codeClose > idx + 1) {
        idx = codeClose + 1;
        continue;
      }
      idx += 1;
      continue;
    }
    if (
      line[idx] === "*" &&
      idx > openPos + 1 &&
      line[idx - 1] !== " " &&
      line[idx + 1] !== "*" &&
      !(
        isAsciiAlnum(line.charCodeAt(idx - 1)) &&
        idx + 1 < line.length &&
        isAsciiAlnum(line.charCodeAt(idx + 1))
      )
    ) {
      return idx;
    }
    idx += 1;
  }
  return -1;
}

export function parseInline(line: string, depth = 0): readonly InlineNode[] {
  if (depth >= MAX_INLINE_DEPTH) {
    return line.length > 0 ? [{ kind: "text", value: line }] : [];
  }

  const parts: InlineNode[] = [];
  let pos = 0;
  let textStart = 0;

  let noCodeClose = false;
  let noParenMathClose = false;
  let noDoubleDollarClose = false;
  let noSingleDollarClose = false;
  let noBoldItalicClose = false;
  let noBoldClose = false;
  let noItalicClose = false;

  function flushText(end: number): void {
    if (end > textStart) parts.push({ kind: "text", value: line.slice(textStart, end) });
  }

  while (pos < line.length) {
    const ch = line[pos];

    if (ch === "`") {
      if (!noCodeClose) {
        const close = findInlineCodeClose(line, pos);
        if (close === -2) noCodeClose = true;
        else if (close > pos + 1) {
          flushText(pos);
          parts.push({ kind: "code", value: line.slice(pos + 1, close) });
          pos = textStart = close + 1;
          continue;
        }
      }
      pos += 1;
      continue;
    }

    if (ch === "\\" && line[pos + 1] === "(") {
      if (!noParenMathClose) {
        const close = line.indexOf("\\)", pos + 2);
        if (close === -1) noParenMathClose = true;
        else if (close > pos + 2) {
          flushText(pos);
          parts.push({ kind: "math", tex: line.slice(pos + 2, close), display: false });
          pos = textStart = close + 2;
          continue;
        }
      }
      pos += 2;
      continue;
    }

    if (ch === "$" && line[pos - 1] !== "\\" && line[pos + 1] === "$") {
      if (!noDoubleDollarClose) {
        const close = findDoubleDollarMathClose(line, pos);
        if (close === -2) noDoubleDollarClose = true;
        else if (close > pos + 2) {
          flushText(pos);
          parts.push({ kind: "math", tex: line.slice(pos + 2, close).trim(), display: false });
          pos = textStart = close + 2;
          continue;
        }
      }
      pos += 2;
      continue;
    }

    if (ch === "$" && line[pos - 1] !== "\\" && line[pos + 1] !== "$") {
      if (!noSingleDollarClose) {
        const close = findSingleDollarMathClose(line, pos);
        if (close === -2) {
          noSingleDollarClose = true;
        } else if (close > pos + 1) {
          flushText(pos);
          parts.push({ kind: "math", tex: line.slice(pos + 1, close), display: false });
          pos = textStart = close + 1;
          continue;
        }
      }
      pos += 1;
      continue;
    }

    if (ch === "*" && line[pos + 1] === "*" && line[pos + 2] === "*" && line[pos + 3] !== "*") {
      if (!noBoldItalicClose) {
        const close = findBoldItalicClose(line, pos);
        if (close === -1) {
          noBoldItalicClose = true;
        } else if (close > pos + 3) {
          flushText(pos);
          parts.push({
            kind: "strong",
            children: [{ kind: "em", children: parseInline(line.slice(pos + 3, close), depth + 1) }],
          });
          pos = textStart = close + 3;
          continue;
        }
      }
      pos += 1;
      continue;
    }

    if (ch === "*" && line[pos + 1] === "*") {
      if (!noBoldClose) {
        const close = findBoldClose(line, pos);
        if (close === -1) noBoldClose = true;
        else if (close > pos + 2) {
          flushText(pos);
          parts.push({ kind: "strong", children: parseInline(line.slice(pos + 2, close), depth + 1) });
          pos = textStart = close + 2;
          continue;
        }
      }
      pos += 2;
      continue;
    }

    if (ch === "*") {
      const isIntrawordOpen =
        pos > 0 &&
        isAsciiAlnum(line.charCodeAt(pos - 1)) &&
        pos + 1 < line.length &&
        isAsciiAlnum(line.charCodeAt(pos + 1));
      if (!noItalicClose && !isIntrawordOpen) {
        const nextCh = line[pos + 1];
        if (nextCh !== undefined && nextCh !== " " && nextCh !== "*") {
          const close = findItalicClose(line, pos);
          if (close === -1) noItalicClose = true;
          else if (close > pos + 1) {
            flushText(pos);
            parts.push({ kind: "em", children: parseInline(line.slice(pos + 1, close), depth + 1) });
            pos = textStart = close + 1;
            continue;
          }
        }
      }
      pos += 1;
      continue;
    }

    pos += 1;
  }

  flushText(line.length);
  return parts;
}

export function inlineHasMath(nodes: readonly InlineNode[]): boolean {
  for (const node of nodes) {
    if (node.kind === "math") return true;
    if ((node.kind === "strong" || node.kind === "em") && inlineHasMath(node.children)) return true;
  }
  return false;
}
