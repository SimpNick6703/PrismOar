import { inlineHasMath, parseInline } from "./inline.js";
import { isTableSeparator, splitTableCells } from "./table.js";
import type { InlineNode, MarkdownBlock, ParsedMarkdown } from "./types.js";

const HEADING_PREFIXES: readonly (readonly [string, 2 | 3 | 4 | 5])[] = [
  ["#### ", 5],
  ["### ", 4],
  ["## ", 3],
  ["# ", 2],
];

const isOpeningFence = (trimmedLine: string): boolean => /^```[^`]*$/.test(trimmedLine);
const isClosingFence = (trimmedLine: string): boolean => /^```\s*$/.test(trimmedLine);

type DisplayMathResult =
  | { readonly matched: false; readonly reachedEof: boolean }
  | { readonly matched: true; readonly nextIndex: number; readonly tex: string | null };

function tryParseDisplayMathBlock(
  lines: readonly string[],
  startIndex: number,
  openDelim: "$$" | "\\[",
  closeDelim: "$$" | "\\]",
): DisplayMathResult {
  const line = (lines[startIndex] ?? "").trim();
  if (!line.startsWith(openDelim)) return { matched: false, reachedEof: false };

  const inlineClose = line.indexOf(closeDelim, openDelim.length);
  if (inlineClose !== -1) {
    if (inlineClose === line.length - closeDelim.length) {
      const body = line.slice(openDelim.length, -closeDelim.length).trim();
      return { matched: true, nextIndex: startIndex + 1, tex: body.length > 0 ? body : null };
    }
    return { matched: false, reachedEof: false };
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
  return { matched: false, reachedEof: true };
}

export function parseMarkdown(text: string): ParsedMarkdown {
  const lines = text.split(/\r?\n/);
  const blocks: MarkdownBlock[] = [];
  let hasMath = false;
  let noDoubleDollarBlockClose = false;
  let noBracketMathBlockClose = false;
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

    if (
      (line.startsWith("$$") && !noDoubleDollarBlockClose) ||
      (line.startsWith("\\[") && !noBracketMathBlockClose)
    ) {
      const isDoubleDollar = line.startsWith("$$");
      const res = isDoubleDollar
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
      if (res.reachedEof) {
        if (isDoubleDollar) noDoubleDollarBlockClose = true;
        else noBracketMathBlockClose = true;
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
