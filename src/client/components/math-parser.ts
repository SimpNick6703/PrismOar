import {
  ACCENT_MAP,
  BIG_OPERATORS,
  BLACKBOARD_MAP,
  ENV_DELIMITERS,
  ESCAPED_PUNCTUATION,
  FUNCTION_NAMES,
  GREEK_AND_SYMBOLS,
  MAX_MATH_CHARS,
  MAX_MATH_DEPTH,
  SPACING_WIDTHS,
} from "./math-symbols.js";

export type MathAttrs = Readonly<Record<string, string | boolean>>;

export interface MathNode {
  readonly tag: string;
  readonly children: readonly MathNode[] | string | null;
  readonly attrs?: MathAttrs;
}

interface Cursor {
  readonly src: string;
  pos: number;
  readonly display: boolean;
}

const isAsciiWhitespace = (code: number): boolean => code === 32 || (code >= 9 && code <= 13);
const isAsciiLetter = (code: number): boolean => (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
const isAsciiDigit = (code: number): boolean => code >= 48 && code <= 57;
const isAsciiDigitOrDot = (code: number): boolean => (code >= 48 && code <= 57) || code === 46;
const makeNode = (tag: string, children: readonly MathNode[] | string | null, attrs?: MathAttrs): MathNode =>
  attrs === undefined ? { tag, children } : { tag, children, attrs };

function skipWhitespace(cursor: Cursor): void {
  const { src } = cursor;
  while (cursor.pos < src.length && isAsciiWhitespace(src.charCodeAt(cursor.pos))) {
    cursor.pos += 1;
  }
}

function readCommandName(cursor: Cursor): string {
  const { src } = cursor;
  if (cursor.pos >= src.length) return "";
  if (!isAsciiLetter(src.charCodeAt(cursor.pos))) {
    const ch = src[cursor.pos] ?? "";
    cursor.pos += ch.length;
    return ch;
  }
  const start = cursor.pos;
  while (cursor.pos < src.length && isAsciiLetter(src.charCodeAt(cursor.pos))) {
    cursor.pos += 1;
  }
  return src.slice(start, cursor.pos);
}

function readBalanced(cursor: Cursor, open: string, close: string, allowEscape: boolean): string {
  cursor.pos += 1;
  let depth = 1;
  const start = cursor.pos;
  while (cursor.pos < cursor.src.length && depth > 0) {
    const ch = cursor.src[cursor.pos];
    if (allowEscape && ch === "\\" && cursor.pos + 1 < cursor.src.length) {
      cursor.pos += 2;
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) depth -= 1;
    if (depth > 0) cursor.pos += 1;
  }
  const inner = cursor.src.slice(start, cursor.pos);
  if (cursor.src[cursor.pos] === close) cursor.pos += 1;
  return inner;
}

function readBracedRaw(cursor: Cursor): string {
  skipWhitespace(cursor);
  if (cursor.pos >= cursor.src.length) return "";
  const first = cursor.src[cursor.pos] ?? "";
  if (first === "{") return readBalanced(cursor, "{", "}", true);
  if (first === "\\") {
    const start = cursor.pos;
    cursor.pos += 1;
    readCommandName(cursor);
    return cursor.src.slice(start, cursor.pos);
  }
  cursor.pos += first.length;
  return first;
}

function readOptionalBracketRaw(cursor: Cursor): string | null {
  skipWhitespace(cursor);
  return cursor.src[cursor.pos] === "[" ? readBalanced(cursor, "[", "]", false) : null;
}

function wrapRow(nodes: readonly MathNode[]): MathNode {
  if (nodes.length === 0) return makeNode("mrow", null);
  if (nodes.length === 1 && nodes[0] !== undefined) return nodes[0];
  return makeNode("mrow", nodes);
}

function applyMathVariant(node: MathNode, variant: "bold" | "italic"): MathNode {
  if (node.tag === "mi" || node.tag === "mn" || node.tag === "mo" || node.tag === "mtext") {
    if (node.attrs !== undefined && node.attrs["mathvariant"] !== undefined) return node;
    const attrs: MathAttrs =
      node.attrs === undefined ? { mathvariant: variant } : { ...node.attrs, mathvariant: variant };
    return makeNode(node.tag, node.children, attrs);
  }
  if (node.children !== null && typeof node.children !== "string") {
    return makeNode(
      node.tag,
      node.children.map((child) => applyMathVariant(child, variant)),
      node.attrs,
    );
  }
  return node;
}

function readEnvTag(
  src: string,
  pos: number,
  prefix: "\\begin{" | "\\end{",
): { readonly name: string; readonly endPos: number } | null {
  if (!src.startsWith(prefix, pos)) return null;
  const closeBrace = src.indexOf("}", pos + prefix.length);
  if (closeBrace === -1) return null;
  return { name: src.slice(pos + prefix.length, closeBrace).trim(), endPos: closeBrace + 1 };
}

function findMatchingEnvEnd(
  src: string,
  startPos: number,
  envName: string,
): { readonly bodyEnd: number; readonly afterEnd: number } | null {
  let pos = startPos;
  let envDepth = 1;
  while (pos < src.length) {
    if (src[pos] === "\\") {
      if (src[pos + 1] === "\\") {
        pos += 2;
        continue;
      }
      const beginTag = readEnvTag(src, pos, "\\begin{");
      if (beginTag !== null) {
        if (beginTag.name === envName) envDepth += 1;
        pos = beginTag.endPos;
        continue;
      }
      const endTag = readEnvTag(src, pos, "\\end{");
      if (endTag !== null) {
        if (endTag.name === envName) {
          envDepth -= 1;
          if (envDepth === 0) return { bodyEnd: pos, afterEnd: endTag.endPos };
        }
        pos = endTag.endPos;
        continue;
      }
    }
    pos += 1;
  }
  return null;
}

function splitTopLevel(input: string, delimiter: "\\\\" | "&"): string[] {
  const parts: string[] = [];
  let start = 0;
  let braceDepth = 0;
  let envDepth = 0;
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch === "\\") {
      if (input[i + 1] === "\\") {
        if (delimiter === "\\\\" && braceDepth === 0 && envDepth === 0) {
          parts.push(input.slice(start, i));
          start = i + 2;
        }
        i += 2;
        continue;
      }
      const beginTag = readEnvTag(input, i, "\\begin{");
      if (beginTag !== null) {
        envDepth += 1;
        i = beginTag.endPos;
        continue;
      }
      const endTag = readEnvTag(input, i, "\\end{");
      if (endTag !== null) {
        envDepth = Math.max(0, envDepth - 1);
        i = endTag.endPos;
        continue;
      }
      i += i + 1 < input.length ? 2 : 1;
      continue;
    }
    if (ch === "{") braceDepth += 1;
    else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (delimiter === "&" && ch === "&" && braceDepth === 0 && envDepth === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
    i += 1;
  }
  parts.push(input.slice(start));
  return parts;
}

function parseSubExpr(cursor: Cursor, raw: string, depth: number): MathNode {
  if (depth >= MAX_MATH_DEPTH) return makeNode("mtext", raw);
  const sub: Cursor = { src: raw, pos: 0, display: cursor.display };
  return wrapRow(parseSequence(sub, depth + 1));
}

function renderEnvironment(cursor: Cursor, envName: string, body: string, depth: number): MathNode {
  const trNodes = splitTopLevel(body, "\\\\")
    .map((r) => r.trim())
    .filter((r) => r.length > 0)
    .map((rowText) => {
      const cells = splitTopLevel(rowText, "&").map((cell) =>
        makeNode("mtd", [parseSubExpr(cursor, cell.trim(), depth + 1)]),
      );
      return makeNode("mtr", cells);
    });
  const table = makeNode("mtable", trNodes);
  const delims = ENV_DELIMITERS.get(envName);
  if (delims === undefined) return table;
  const [left, right] = delims;
  const children: MathNode[] = [makeNode("mo", left), table];
  if (right !== null) children.push(makeNode("mo", right));
  return makeNode("mrow", children);
}

interface AtomResult {
  readonly node: MathNode;
  readonly isBigOp: boolean;
}

const makeAtom = (node: MathNode, isBigOp = false): AtomResult => ({ node, isBigOp });

function unescapeLatexText(raw: string): string {
  return raw.replace(/\\([%${}&_#])/g, "$1").replace(/\\ /g, " ");
}

function parseCommand(cursor: Cursor, depth: number): AtomResult {
  const cmd = readCommandName(cursor);
  if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac") {
    const num = parseSubExpr(cursor, readBracedRaw(cursor), depth + 1);
    const den = parseSubExpr(cursor, readBracedRaw(cursor), depth + 1);
    return makeAtom(makeNode("mfrac", [num, den]));
  }
  if (cmd === "sqrt") {
    const optIndex = readOptionalBracketRaw(cursor);
    const radicand = parseSubExpr(cursor, readBracedRaw(cursor), depth + 1);
    if (optIndex !== null && optIndex.trim().length > 0) {
      return makeAtom(makeNode("mroot", [radicand, parseSubExpr(cursor, optIndex, depth + 1)]));
    }
    return makeAtom(makeNode("msqrt", [radicand]));
  }
  if (cmd === "text" || cmd === "textrm" || cmd === "textup") {
    return makeAtom(makeNode("mtext", unescapeLatexText(readBracedRaw(cursor))));
  }
  if (cmd === "mathrm" || cmd === "operatorname") {
    return makeAtom(makeNode("mi", unescapeLatexText(readBracedRaw(cursor)), { mathvariant: "normal" }));
  }
  if (cmd === "mathbf" || cmd === "boldsymbol") {
    return makeAtom(applyMathVariant(parseSubExpr(cursor, readBracedRaw(cursor), depth + 1), "bold"));
  }
  if (cmd === "mathit") {
    return makeAtom(applyMathVariant(parseSubExpr(cursor, readBracedRaw(cursor), depth + 1), "italic"));
  }
  if (cmd === "mathbb") {
    const raw = readBracedRaw(cursor).trim();
    return makeAtom(makeNode("mi", BLACKBOARD_MAP.get(raw) ?? raw));
  }
  if (cmd === "left" || cmd === "right") {
    skipWhitespace(cursor);
    const nextCh = cursor.src[cursor.pos] ?? "";
    if (nextCh === ".") {
      cursor.pos += 1;
      return makeAtom(makeNode("mo", ""));
    }
    if (nextCh === "\\") {
      cursor.pos += 1;
      const delim = readCommandName(cursor);
      return makeAtom(makeNode("mo", GREEK_AND_SYMBOLS.get(delim)?.ch ?? delim));
    }
    cursor.pos += nextCh.length;
    return makeAtom(makeNode("mo", nextCh));
  }
  if (cmd === "begin") {
    const envName = readBracedRaw(cursor).trim();
    const match = findMatchingEnvEnd(cursor.src, cursor.pos, envName);
    if (match === null) return makeAtom(makeNode("mtext", `\\begin{${envName}}`));
    const body = cursor.src.slice(cursor.pos, match.bodyEnd);
    cursor.pos = match.afterEnd;
    return makeAtom(renderEnvironment(cursor, envName, body, depth + 1));
  }
  const spaceWidth = SPACING_WIDTHS.get(cmd);
  if (spaceWidth !== undefined) return makeAtom(makeNode("mspace", null, { width: spaceWidth }));
  if (ESCAPED_PUNCTUATION.has(cmd)) return makeAtom(makeNode("mo", cmd));
  if (cmd === "\\") return makeAtom(makeNode("mo", " "));

  const accent = ACCENT_MAP.get(cmd);
  if (accent !== undefined) {
    const base = parseSubExpr(cursor, readBracedRaw(cursor), depth + 1);
    return makeAtom(
      makeNode(cmd === "underline" ? "munder" : "mover", [base, makeNode("mo", accent, { accent: "true" })]),
    );
  }
  const bigOp = BIG_OPERATORS.get(cmd);
  if (bigOp !== undefined) return makeAtom(makeNode("mo", bigOp, { largeop: "true" }), true);
  const sym = GREEK_AND_SYMBOLS.get(cmd);
  if (sym !== undefined) return makeAtom(makeNode(sym.tag, sym.ch));
  if (FUNCTION_NAMES.has(cmd)) return makeAtom(makeNode("mi", cmd, { mathvariant: "normal" }));
  return makeAtom(makeNode("mi", `\\${cmd}`));
}

function parseAtom(cursor: Cursor, depth: number): AtomResult | null {
  skipWhitespace(cursor);
  if (cursor.pos >= cursor.src.length) return null;
  if (depth >= MAX_MATH_DEPTH) {
    const rest = cursor.src.slice(cursor.pos);
    cursor.pos = cursor.src.length;
    return makeAtom(makeNode("mtext", rest));
  }

  const ch = cursor.src[cursor.pos] ?? "";
  if (ch === "{") return makeAtom(parseSubExpr(cursor, readBracedRaw(cursor), depth + 1));
  if (ch === "\\") {
    cursor.pos += 1;
    return parseCommand(cursor, depth);
  }

  const code = cursor.src.charCodeAt(cursor.pos);
  if (isAsciiDigit(code)) {
    const start = cursor.pos;
    while (cursor.pos < cursor.src.length && isAsciiDigitOrDot(cursor.src.charCodeAt(cursor.pos))) {
      cursor.pos += 1;
    }
    return makeAtom(makeNode("mn", cursor.src.slice(start, cursor.pos)));
  }
  cursor.pos += 1;
  return makeAtom(makeNode(isAsciiLetter(code) ? "mi" : "mo", ch));
}

function parseSequence(cursor: Cursor, depth: number): MathNode[] {
  const nodes: MathNode[] = [];
  while (cursor.pos < cursor.src.length) {
    skipWhitespace(cursor);
    if (cursor.pos >= cursor.src.length) break;

    const atom = parseAtom(cursor, depth);
    if (atom === null) break;

    let sub: MathNode | null = null;
    let sup: MathNode | null = null;
    for (let i = 0; i < 2; i += 1) {
      skipWhitespace(cursor);
      const next = cursor.src[cursor.pos];
      if (next === "_" && sub === null) {
        cursor.pos += 1;
        sub = parseSubExpr(cursor, readBracedRaw(cursor), depth + 1);
      } else if (next === "^" && sup === null) {
        cursor.pos += 1;
        sup = parseSubExpr(cursor, readBracedRaw(cursor), depth + 1);
      } else {
        break;
      }
    }

    const useUnderOver = atom.isBigOp && cursor.display;
    if (sub !== null && sup !== null) {
      nodes.push(makeNode(useUnderOver ? "munderover" : "msubsup", [atom.node, sub, sup]));
    } else if (sub !== null) {
      nodes.push(makeNode(useUnderOver ? "munder" : "msub", [atom.node, sub]));
    } else if (sup !== null) {
      nodes.push(makeNode(useUnderOver ? "mover" : "msup", [atom.node, sup]));
    } else {
      nodes.push(atom.node);
    }
  }
  return nodes;
}

export interface ParsedMath {
  readonly trimmed: string;
  readonly root: MathNode;
}

export function parseLatexToMathMl(tex: string, display: boolean): ParsedMath {
  const trimmed = tex.trim().slice(0, MAX_MATH_CHARS);
  const cursor: Cursor = { src: trimmed, pos: 0, display };
  return { trimmed, root: wrapRow(parseSequence(cursor, 0)) };
}
