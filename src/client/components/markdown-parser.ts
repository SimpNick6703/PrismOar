export const MAX_INLINE_DEPTH = 8;

export type InlineNode =
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "code"; readonly value: string }
  | { readonly kind: "math"; readonly tex: string; readonly display: boolean }
  | { readonly kind: "strong"; readonly children: readonly InlineNode[] }
  | { readonly kind: "em"; readonly children: readonly InlineNode[] };

export type MarkdownBlock =
  | { readonly kind: "code"; readonly code: string }
  | { readonly kind: "math"; readonly tex: string }
  | {
      readonly kind: "table";
      readonly headers: readonly (readonly InlineNode[])[];
      readonly rows: readonly (readonly (readonly InlineNode[])[])[];
    }
  | { readonly kind: "heading"; readonly level: 2 | 3 | 4 | 5; readonly children: readonly InlineNode[] }
  | { readonly kind: "ul"; readonly items: readonly (readonly InlineNode[])[] }
  | { readonly kind: "ol"; readonly items: readonly (readonly InlineNode[])[] }
  | { readonly kind: "paragraph"; readonly children: readonly InlineNode[] };

export interface ParsedMarkdown {
  readonly blocks: readonly MarkdownBlock[];
  readonly hasMath: boolean;
}

const HEADING_PREFIXES: readonly (readonly [string, 2 | 3 | 4 | 5])[] = [
  ["#### ", 5],
  ["### ", 4],
  ["## ", 3],
  ["# ", 2],
];

const isAsciiWhitespace = (code: number): boolean => code === 32 || (code >= 9 && code <= 13);
const isAsciiDigit = (code: number): boolean => code >= 48 && code <= 57;
const isAsciiAlnum = (code: number): boolean =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
const isOpeningFence = (trimmedLine: string): boolean => /^```[^`]*$/.test(trimmedLine);
const isClosingFence = (trimmedLine: string): boolean => /^```\s*$/.test(trimmedLine);

const INVALID_MATH_TRAILING = "([{,;:—–\"";

function findDoubleDollarMathClose(line: string, openPos: number): number {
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

function findSingleDollarMathClose(line: string, openPos: number): number {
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
        const close = line.indexOf("`", pos + 1);
        if (close === -1) noCodeClose = true;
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
        let close = line.indexOf("***", pos + 3);
        while (close !== -1 && (line[close - 1] === "*" || line[close + 3] === "*")) {
          close = line.indexOf("***", close + 1);
        }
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
    }

    if (ch === "*" && line[pos + 1] === "*") {
      if (!noBoldClose) {
        const close = line.indexOf("**", pos + 2);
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
          let close = line.indexOf("*", pos + 2);
          while (
            close !== -1 &&
            (line[close - 1] === " " ||
              line[close + 1] === "*" ||
              (isAsciiAlnum(line.charCodeAt(close - 1)) &&
                close + 1 < line.length &&
                isAsciiAlnum(line.charCodeAt(close + 1))))
          ) {
            close = line.indexOf("*", close + 1);
          }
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

function inlineHasMath(nodes: readonly InlineNode[]): boolean {
  for (const node of nodes) {
    if (node.kind === "math") return true;
    if ((node.kind === "strong" || node.kind === "em") && inlineHasMath(node.children)) return true;
  }
  return false;
}

export function splitTableCells(line: string): string[] {
  const trimmed = line.trim();
  const segments: string[] = [];
  let current = "";
  let inCode = false;
  let endedWithPipe = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i] ?? "";
    if (!inCode && ch === "\\" && trimmed[i + 1] === "(") {
      const close = trimmed.indexOf("\\)", i + 2);
      if (close > i + 2) {
        current += trimmed.slice(i, close + 2);
        i = close + 1;
        endedWithPipe = false;
        continue;
      }
    }
    if (!inCode && ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
      endedWithPipe = false;
      continue;
    }
    if (!inCode && ch === "$" && trimmed[i - 1] !== "\\") {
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
      inCode = !inCode;
      current += ch;
      endedWithPipe = false;
      continue;
    }
    if (!inCode && ch === "|") {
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

type DisplayMathResult =
  | { readonly matched: false }
  | { readonly matched: true; readonly nextIndex: number; readonly tex: string | null };

function tryParseDisplayMathBlock(
  lines: readonly string[],
  startIndex: number,
  openDelim: "$$" | "\\[",
  closeDelim: "$$" | "\\]",
): DisplayMathResult {
  const line = (lines[startIndex] ?? "").trim();
  if (!line.startsWith(openDelim)) return { matched: false };

  const inlineClose = line.indexOf(closeDelim, openDelim.length);
  if (inlineClose !== -1) {
    if (inlineClose === line.length - closeDelim.length) {
      const body = line.slice(openDelim.length, -closeDelim.length).trim();
      return { matched: true, nextIndex: startIndex + 1, tex: body.length > 0 ? body : null };
    }
    return { matched: false };
  }

  const mathLines: string[] = [];
  const firstBody = line.slice(openDelim.length).trim();
  if (firstBody.length > 0) mathLines.push(firstBody);
  for (let m = startIndex + 1; m < lines.length; m += 1) {
    const mathLine = (lines[m] ?? "").trim();
    if (mathLine.endsWith(closeDelim)) {
      const beforeEnd = mathLine.slice(0, -closeDelim.length).trim();
      if (beforeEnd.length > 0) mathLines.push(beforeEnd);
      const joined = mathLines.join("\n");
      return { matched: true, nextIndex: m + 1, tex: joined.trim().length > 0 ? joined : null };
    }
    mathLines.push(lines[m] ?? "");
  }
  return { matched: false };
}

export function parseMarkdown(text: string): ParsedMarkdown {
  const lines = text.split(/\r?\n/);
  const blocks: MarkdownBlock[] = [];
  let hasMath = false;
  let listItems: (readonly InlineNode[])[] = [];
  let orderedItems: (readonly InlineNode[])[] = [];

  function parseInlineTracked(raw: string): readonly InlineNode[] {
    const nodes = parseInline(raw, 0);
    if (!hasMath && inlineHasMath(nodes)) hasMath = true;
    return nodes;
  }

  function flushLists(): void {
    if (listItems.length > 0) {
      blocks.push({ kind: "ul", items: listItems });
      listItems = [];
    }
    if (orderedItems.length > 0) {
      blocks.push({ kind: "ol", items: orderedItems });
      orderedItems = [];
    }
  }

  let i = 0;
  while (i < lines.length) {
    const line = (lines[i] ?? "").trim();

    if (isOpeningFence(line)) {
      flushLists();
      const codeLines: string[] = [];
      let c = i + 1;
      while (c < lines.length) {
        const fenceLine = lines[c] ?? "";
        if (isClosingFence(fenceLine.trim())) {
          c += 1;
          break;
        }
        codeLines.push(fenceLine);
        c += 1;
      }
      blocks.push({ kind: "code", code: codeLines.join("\n") });
      i = c;
      continue;
    }

    if (line.startsWith("$$") || line.startsWith("\\[")) {
      const res = line.startsWith("$$")
        ? tryParseDisplayMathBlock(lines, i, "$$", "$$")
        : tryParseDisplayMathBlock(lines, i, "\\[", "\\]");
      if (res.matched) {
        flushLists();
        if (res.tex !== null) {
          hasMath = true;
          blocks.push({ kind: "math", tex: res.tex });
        }
        i = res.nextIndex;
        continue;
      }
    }

    if (line.length === 0) {
      flushLists();
      i += 1;
      continue;
    }

    const nextLine = (lines[i + 1] ?? "").trim();
    if (line.includes("|") && nextLine.length > 0 && isTableSeparator(nextLine)) {
      const rawHeaders = splitTableCells(line);
      if (rawHeaders.length > 0) {
        flushLists();
        const headers = rawHeaders.map((h) => parseInlineTracked(h));
        const rows: (readonly InlineNode[])[][] = [];
        let r = i + 2;
        while (r < lines.length) {
          const rowLine = (lines[r] ?? "").trim();
          if (rowLine.length === 0 || !rowLine.includes("|") || isOpeningFence(rowLine)) break;
          const cells = splitTableCells(rowLine);
          rows.push(rawHeaders.map((_, ci) => parseInlineTracked(cells[ci] ?? "")));
          r += 1;
        }
        blocks.push({ kind: "table", headers, rows });
        i = r;
        continue;
      }
    }

    let matchedHeading = false;
    for (const [prefix, level] of HEADING_PREFIXES) {
      if (line.startsWith(prefix)) {
        flushLists();
        blocks.push({ kind: "heading", level, children: parseInlineTracked(line.slice(prefix.length)) });
        i += 1;
        matchedHeading = true;
        break;
      }
    }
    if (matchedHeading) continue;

    if (line.startsWith("- ") || line.startsWith("* ")) {
      if (orderedItems.length > 0) flushLists();
      listItems.push(parseInlineTracked(line.slice(2)));
      i += 1;
      continue;
    }
    const orderedMatch = /^\d+\.\s+(.+)$/.exec(line);
    if (orderedMatch !== null && orderedMatch[1] !== undefined) {
      if (listItems.length > 0) flushLists();
      orderedItems.push(parseInlineTracked(orderedMatch[1]));
      i += 1;
      continue;
    }

    flushLists();
    blocks.push({ kind: "paragraph", children: parseInlineTracked(line) });
    i += 1;
  }

  flushLists();
  return { blocks, hasMath };
}
