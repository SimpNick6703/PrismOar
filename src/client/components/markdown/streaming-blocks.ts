import { parseMarkdown } from "./blocks.js";
import { isTableSeparator, splitTableCells } from "./table.js";
import type { MarkdownBlock, ParsedMarkdown } from "./types.js";

const HEADING_PREFIXES: readonly string[] = ["#### ", "### ", "## ", "# "];

const isOpeningFence = (trimmedLine: string): boolean => /^```[^`]*$/.test(trimmedLine);
const isClosingFence = (trimmedLine: string): boolean => /^```\s*$/.test(trimmedLine);
const isUnorderedListLine = (trimmedLine: string): boolean =>
  trimmedLine.startsWith("- ") || trimmedLine.startsWith("* ");
const isOrderedListLine = (trimmedLine: string): boolean => /^\d+\.\s+.+$/.test(trimmedLine);

interface LineSpan {
  readonly trimmed: string;
  readonly start: number;
  readonly endWithNewline: number;
  readonly hasNewline: boolean;
}

function splitLinesWithOffsets(text: string): readonly LineSpan[] {
  const spans: LineSpan[] = [];
  let pos = 0;
  while (pos < text.length) {
    const nlIdx = text.indexOf("\n", pos);
    if (nlIdx === -1) {
      const raw = text.slice(pos);
      spans.push({
        trimmed: raw.trim(),
        start: pos,
        endWithNewline: text.length,
        hasNewline: false,
      });
      break;
    }
    const rawEnd = nlIdx > pos && text[nlIdx - 1] === "\r" ? nlIdx - 1 : nlIdx;
    const raw = text.slice(pos, rawEnd);
    spans.push({
      trimmed: raw.trim(),
      start: pos,
      endWithNewline: nlIdx + 1,
      hasNewline: true,
    });
    pos = nlIdx + 1;
  }
  return spans;
}

type DisplayMathScan =
  | { readonly kind: "not-math" }
  | { readonly kind: "unclosed" }
  | { readonly kind: "closed"; readonly endLineIndex: number };

function scanDisplayMath(
  spans: readonly LineSpan[],
  startIndex: number,
  openDelim: "$$" | "\\[",
  closeDelim: "$$" | "\\]",
): DisplayMathScan {
  const first = spans[startIndex];
  if (first === undefined || !first.trimmed.startsWith(openDelim)) {
    return { kind: "not-math" };
  }
  const inlineClose = first.trimmed.indexOf(closeDelim, openDelim.length);
  if (inlineClose !== -1) {
    if (inlineClose === first.trimmed.length - closeDelim.length) {
      return first.hasNewline
        ? { kind: "closed", endLineIndex: startIndex }
        : { kind: "unclosed" };
    }
    return { kind: "not-math" };
  }
  for (let m = startIndex + 1; m < spans.length; m += 1) {
    const mathSpan = spans[m];
    if (mathSpan !== undefined && mathSpan.trimmed.endsWith(closeDelim)) {
      return mathSpan.hasNewline
        ? { kind: "closed", endLineIndex: m }
        : { kind: "unclosed" };
    }
  }
  return { kind: "unclosed" };
}

/**
 * Finds the exact character offset in `text` up to which all Markdown blocks
 * are confirmed complete and immutable under future chunk appends.
 *
 * Holds back unclosed fenced code blocks, unclosed display math (`$$` / `\[`),
 * active tables (and any line with `|` whose next line is still incomplete),
 * active unordered/ordered lists, and any trailing line not yet terminated by `\n`.
 */
export function findConfirmedMarkdownOffset(text: string): number {
  const spans = splitLinesWithOffsets(text);
  let confirmedOffset = 0;
  let activeList: "ul" | "ol" | null = null;
  let i = 0;

  while (i < spans.length) {
    const span = spans[i];
    if (span === undefined || !span.hasNewline) {
      break;
    }
    const line = span.trimmed;

    if (isOpeningFence(line)) {
      if (activeList !== null) {
        confirmedOffset = span.start;
        activeList = null;
      }
      let closingIdx = -1;
      for (let c = i + 1; c < spans.length; c += 1) {
        const fenceSpan = spans[c];
        if (fenceSpan !== undefined && isClosingFence(fenceSpan.trimmed)) {
          if (fenceSpan.hasNewline) {
            closingIdx = c;
          }
          break;
        }
      }
      if (closingIdx === -1) {
        break;
      }
      const closeSpan = spans[closingIdx];
      if (closeSpan === undefined) {
        break;
      }
      confirmedOffset = closeSpan.endWithNewline;
      i = closingIdx + 1;
      continue;
    }

    if (line.startsWith("$$") || line.startsWith("\\[")) {
      const isDoubleDollar = line.startsWith("$$");
      const scan = isDoubleDollar
        ? scanDisplayMath(spans, i, "$$", "$$")
        : scanDisplayMath(spans, i, "\\[", "\\]");
      if (scan.kind === "unclosed") {
        break;
      }
      if (scan.kind === "closed") {
        if (activeList !== null) {
          confirmedOffset = span.start;
          activeList = null;
        }
        const closeSpan = spans[scan.endLineIndex];
        if (closeSpan === undefined) {
          break;
        }
        confirmedOffset = closeSpan.endWithNewline;
        i = scan.endLineIndex + 1;
        continue;
      }
    }

    if (line.length === 0) {
      activeList = null;
      confirmedOffset = span.endWithNewline;
      i += 1;
      continue;
    }

    if (line.includes("|")) {
      const nextSpan = spans[i + 1];
      if (nextSpan === undefined || !nextSpan.hasNewline) {
        // Cannot know yet whether the following line will be a table separator.
        if (activeList !== null && !isUnorderedListLine(line) && !isOrderedListLine(line)) {
          confirmedOffset = span.start;
        }
        break;
      }
      if (nextSpan.trimmed.length > 0 && isTableSeparator(nextSpan.trimmed)) {
        const rawHeaders = splitTableCells(line);
        if (rawHeaders.length > 0) {
          if (activeList !== null) {
            confirmedOffset = span.start;
            activeList = null;
          }
          let r = i + 2;
          let terminatedAt = -1;
          while (r < spans.length) {
            const rowSpan = spans[r];
            if (rowSpan === undefined || !rowSpan.hasNewline) {
              break;
            }
            const rowLine = rowSpan.trimmed;
            if (rowLine.length === 0 || !rowLine.includes("|") || isOpeningFence(rowLine)) {
              terminatedAt = r;
              break;
            }
            r += 1;
          }
          if (terminatedAt === -1) {
            break;
          }
          const termSpan = spans[terminatedAt];
          if (termSpan === undefined) {
            break;
          }
          confirmedOffset = termSpan.start;
          i = terminatedAt;
          continue;
        }
      }
    }

    if (HEADING_PREFIXES.some((prefix) => line.startsWith(prefix))) {
      activeList = null;
      confirmedOffset = span.endWithNewline;
      i += 1;
      continue;
    }

    if (isUnorderedListLine(line)) {
      if (activeList === "ol") {
        confirmedOffset = span.start;
      }
      activeList = "ul";
      i += 1;
      continue;
    }

    if (isOrderedListLine(line)) {
      if (activeList === "ul") {
        confirmedOffset = span.start;
      }
      activeList = "ol";
      i += 1;
      continue;
    }

    activeList = null;
    confirmedOffset = span.endWithNewline;
    i += 1;
  }

  return confirmedOffset;
}

export interface CompletedMarkdownBlock {
  readonly id: string;
  readonly index: number;
  readonly block: MarkdownBlock;
}

export interface StreamingMarkdownState {
  readonly replyId: string;
  readonly confirmedEndOffset: number;
  readonly confirmedPrefix: string;
  readonly completedBlocks: readonly CompletedMarkdownBlock[];
  readonly activeBlocks: readonly MarkdownBlock[];
}

export type MarkdownParseFn = (text: string) => ParsedMarkdown;

/**
 * Advances incremental streaming Markdown state from `prev` to `(replyId, text)`:
 * - Resets cached completed blocks when `replyId` changes or `text` is not an
 *   append-only extension of `prev.confirmedPrefix`.
 * - Scans only `text.slice(baseOffset)` for newly confirmed blocks and parses
 *   newly confirmed slices once, preserving object identity of earlier blocks.
 * - Re-parses only the trailing unconfirmed tail on every frame.
 */
export function advanceStreamingMarkdownState(
  prev: StreamingMarkdownState | null,
  replyId: string,
  text: string,
  parseFn: MarkdownParseFn = parseMarkdown,
): StreamingMarkdownState {
  const canReuse =
    prev !== null &&
    prev.replyId === replyId &&
    text.length >= prev.confirmedEndOffset &&
    text.startsWith(prev.confirmedPrefix);

  const baseOffset = canReuse ? prev.confirmedEndOffset : 0;
  let completedBlocks = canReuse ? prev.completedBlocks : [];

  const remaining = baseOffset === 0 ? text : text.slice(baseOffset);
  const newlyConfirmedLen = findConfirmedMarkdownOffset(remaining);

  let nextConfirmedEndOffset = baseOffset;
  let nextConfirmedPrefix = canReuse ? prev.confirmedPrefix : "";

  if (newlyConfirmedLen > 0) {
    const newlyConfirmedChunk = remaining.slice(0, newlyConfirmedLen);
    const parsedNew = parseFn(newlyConfirmedChunk).blocks;
    if (parsedNew.length > 0) {
      const startIndex = completedBlocks.length;
      const appended: CompletedMarkdownBlock[] = parsedNew.map((block, offset) => ({
        id: `${replyId}-b-${startIndex + offset}`,
        index: startIndex + offset,
        block,
      }));
      completedBlocks = [...completedBlocks, ...appended];
    }
    nextConfirmedEndOffset = baseOffset + newlyConfirmedLen;
    nextConfirmedPrefix = text.slice(0, nextConfirmedEndOffset);
  }

  const activeTail =
    nextConfirmedEndOffset === 0 ? text : text.slice(nextConfirmedEndOffset);
  const activeBlocks = activeTail.length > 0 ? parseFn(activeTail).blocks : [];

  return {
    replyId,
    confirmedEndOffset: nextConfirmedEndOffset,
    confirmedPrefix: nextConfirmedPrefix,
    completedBlocks,
    activeBlocks,
  };
}
