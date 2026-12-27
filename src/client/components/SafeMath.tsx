import { createElement, memo, type ReactElement, type ReactNode } from "react";

const MAX_MATH_CHARS = 4_000;
const MAX_MATH_DEPTH = 16;

const GREEK_AND_SYMBOLS: Readonly<Record<string, { readonly ch: string; readonly tag: "mi" | "mo" }>> = {
  alpha: { ch: "α", tag: "mi" },
  beta: { ch: "β", tag: "mi" },
  gamma: { ch: "γ", tag: "mi" },
  delta: { ch: "δ", tag: "mi" },
  epsilon: { ch: "ϵ", tag: "mi" },
  varepsilon: { ch: "ε", tag: "mi" },
  zeta: { ch: "ζ", tag: "mi" },
  eta: { ch: "η", tag: "mi" },
  theta: { ch: "θ", tag: "mi" },
  vartheta: { ch: "ϑ", tag: "mi" },
  iota: { ch: "ι", tag: "mi" },
  kappa: { ch: "κ", tag: "mi" },
  lambda: { ch: "λ", tag: "mi" },
  mu: { ch: "μ", tag: "mi" },
  nu: { ch: "ν", tag: "mi" },
  xi: { ch: "ξ", tag: "mi" },
  pi: { ch: "π", tag: "mi" },
  varpi: { ch: "ϖ", tag: "mi" },
  rho: { ch: "ρ", tag: "mi" },
  varrho: { ch: "ϱ", tag: "mi" },
  sigma: { ch: "σ", tag: "mi" },
  varsigma: { ch: "ς", tag: "mi" },
  tau: { ch: "τ", tag: "mi" },
  upsilon: { ch: "υ", tag: "mi" },
  phi: { ch: "ϕ", tag: "mi" },
  varphi: { ch: "φ", tag: "mi" },
  chi: { ch: "χ", tag: "mi" },
  psi: { ch: "ψ", tag: "mi" },
  omega: { ch: "ω", tag: "mi" },
  Gamma: { ch: "Γ", tag: "mi" },
  Delta: { ch: "Δ", tag: "mi" },
  Theta: { ch: "Θ", tag: "mi" },
  Lambda: { ch: "Λ", tag: "mi" },
  Xi: { ch: "Ξ", tag: "mi" },
  Pi: { ch: "Π", tag: "mi" },
  Sigma: { ch: "Σ", tag: "mi" },
  Upsilon: { ch: "Υ", tag: "mi" },
  Phi: { ch: "Φ", tag: "mi" },
  Psi: { ch: "Ψ", tag: "mi" },
  Omega: { ch: "Ω", tag: "mi" },
  infty: { ch: "∞", tag: "mi" },
  emptyset: { ch: "∅", tag: "mi" },
  varnothing: { ch: "∅", tag: "mi" },
  partial: { ch: "∂", tag: "mo" },
  nabla: { ch: "∇", tag: "mo" },
  times: { ch: "×", tag: "mo" },
  cdot: { ch: "⋅", tag: "mo" },
  div: { ch: "÷", tag: "mo" },
  pm: { ch: "±", tag: "mo" },
  mp: { ch: "∓", tag: "mo" },
  le: { ch: "≤", tag: "mo" },
  leq: { ch: "≤", tag: "mo" },
  ge: { ch: "≥", tag: "mo" },
  geq: { ch: "≥", tag: "mo" },
  ne: { ch: "≠", tag: "mo" },
  neq: { ch: "≠", tag: "mo" },
  approx: { ch: "≈", tag: "mo" },
  equiv: { ch: "≡", tag: "mo" },
  propto: { ch: "∝", tag: "mo" },
  sim: { ch: "∼", tag: "mo" },
  simeq: { ch: "≃", tag: "mo" },
  cong: { ch: "≅", tag: "mo" },
  in: { ch: "∈", tag: "mo" },
  notin: { ch: "∉", tag: "mo" },
  subset: { ch: "⊂", tag: "mo" },
  subseteq: { ch: "⊆", tag: "mo" },
  supset: { ch: "⊃", tag: "mo" },
  supseteq: { ch: "⊇", tag: "mo" },
  cup: { ch: "∪", tag: "mo" },
  cap: { ch: "∩", tag: "mo" },
  setminus: { ch: "∖", tag: "mo" },
  forall: { ch: "∀", tag: "mo" },
  exists: { ch: "∃", tag: "mo" },
  nexists: { ch: "∄", tag: "mo" },
  neg: { ch: "¬", tag: "mo" },
  land: { ch: "∧", tag: "mo" },
  lor: { ch: "∨", tag: "mo" },
  to: { ch: "→", tag: "mo" },
  rightarrow: { ch: "→", tag: "mo" },
  leftarrow: { ch: "←", tag: "mo" },
  leftrightarrow: { ch: "↔", tag: "mo" },
  Rightarrow: { ch: "⇒", tag: "mo" },
  Leftarrow: { ch: "⇐", tag: "mo" },
  Leftrightarrow: { ch: "⇔", tag: "mo" },
  implies: { ch: "⟹", tag: "mo" },
  iff: { ch: "⟺", tag: "mo" },
  mapsto: { ch: "↦", tag: "mo" },
  dots: { ch: "…", tag: "mo" },
  ldots: { ch: "…", tag: "mo" },
  cdots: { ch: "⋯", tag: "mo" },
  vdots: { ch: "⋮", tag: "mo" },
  ddots: { ch: "⋱", tag: "mo" },
  perp: { ch: "⊥", tag: "mo" },
  parallel: { ch: "∥", tag: "mo" },
  angle: { ch: "∠", tag: "mo" },
  circ: { ch: "∘", tag: "mo" },
  bullet: { ch: "•", tag: "mo" },
  ast: { ch: "∗", tag: "mo" },
  star: { ch: "⋆", tag: "mo" },
  oplus: { ch: "⊕", tag: "mo" },
  otimes: { ch: "⊗", tag: "mo" },
  prime: { ch: "′", tag: "mo" },
  lceil: { ch: "⌈", tag: "mo" },
  rceil: { ch: "⌉", tag: "mo" },
  lfloor: { ch: "⌊", tag: "mo" },
  rfloor: { ch: "⌋", tag: "mo" },
};

const BIG_OPERATORS: Readonly<Record<string, string>> = {
  sum: "∑",
  prod: "∏",
  int: "∫",
  iint: "∬",
  iiint: "∭",
  oint: "∮",
  lim: "lim",
  max: "max",
  min: "min",
  sup: "sup",
  inf: "inf",
  bigcup: "⋃",
  bigcap: "⋂",
};

const ACCENT_MAP: Readonly<Record<string, string>> = {
  hat: "^",
  widehat: "^",
  bar: "¯",
  overline: "‾",
  tilde: "~",
  widetilde: "~",
  vec: "→",
  dot: "˙",
  ddot: "¨",
  underline: "_",
};

const BLACKBOARD_MAP: Readonly<Record<string, string>> = {
  R: "ℝ",
  N: "ℕ",
  Z: "ℤ",
  Q: "ℚ",
  C: "ℂ",
  E: "𝔼",
  P: "ℙ",
};

const FUNCTION_NAMES = new Set<string>([
  "sin",
  "cos",
  "tan",
  "cot",
  "sec",
  "csc",
  "arcsin",
  "arccos",
  "arctan",
  "sinh",
  "cosh",
  "tanh",
  "log",
  "ln",
  "exp",
  "arg",
  "det",
  "dim",
  "gcd",
  "mod",
  "Pr",
  "floor",
  "ceil",
  "round",
]);

interface Cursor {
  readonly src: string;
  pos: number;
  seq: number;
  readonly display: boolean;
}

function nextKey(cursor: Cursor, prefix: string): string {
  cursor.seq += 1;
  return `${prefix}-${cursor.seq}`;
}

function skipWhitespace(cursor: Cursor): void {
  while (cursor.pos < cursor.src.length && /\s/.test(cursor.src[cursor.pos] ?? "")) {
    cursor.pos += 1;
  }
}

function readBracedRaw(cursor: Cursor): string {
  skipWhitespace(cursor);
  if (cursor.src[cursor.pos] !== "{") {
    const ch = cursor.src[cursor.pos] ?? "";
    cursor.pos += ch.length;
    return ch;
  }
  cursor.pos += 1;
  let depth = 1;
  const start = cursor.pos;
  while (cursor.pos < cursor.src.length && depth > 0) {
    const ch = cursor.src[cursor.pos];
    if (ch === "\\" && cursor.pos + 1 < cursor.src.length) {
      cursor.pos += 2;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    if (depth > 0) cursor.pos += 1;
  }
  const inner = cursor.src.slice(start, cursor.pos);
  if (cursor.src[cursor.pos] === "}") cursor.pos += 1;
  return inner;
}

function readOptionalBracketRaw(cursor: Cursor): string | null {
  skipWhitespace(cursor);
  if (cursor.src[cursor.pos] !== "[") {
    return null;
  }
  cursor.pos += 1;
  const start = cursor.pos;
  let depth = 1;
  while (cursor.pos < cursor.src.length && depth > 0) {
    const ch = cursor.src[cursor.pos];
    if (ch === "[") depth += 1;
    else if (ch === "]") depth -= 1;
    if (depth > 0) cursor.pos += 1;
  }
  const inner = cursor.src.slice(start, cursor.pos);
  if (cursor.src[cursor.pos] === "]") cursor.pos += 1;
  return inner;
}

function mNode(tag: string, key: string, children: ReactNode, attrs?: Record<string, string | boolean>): ReactElement {
  return createElement(tag, { key, ...(attrs ?? {}) }, children);
}

function wrapRow(cursor: Cursor, nodes: ReactNode[]): ReactNode {
  if (nodes.length === 0) {
    return mNode("mrow", nextKey(cursor, "empty"), null);
  }
  if (nodes.length === 1) {
    return nodes[0];
  }
  return mNode("mrow", nextKey(cursor, "row"), nodes);
}

function parseSubExpr(cursor: Cursor, raw: string, depth: number): ReactNode {
  if (depth >= MAX_MATH_DEPTH) {
    return mNode("mtext", nextKey(cursor, "lim"), raw);
  }
  const sub: Cursor = { src: raw, pos: 0, seq: cursor.seq, display: cursor.display };
  const nodes = parseSequence(sub, depth + 1, false);
  cursor.seq = sub.seq;
  return wrapRow(cursor, nodes);
}

function readCommandName(cursor: Cursor): string {
  const first = cursor.src[cursor.pos] ?? "";
  if (!/[A-Za-z]/.test(first)) {
    cursor.pos += first.length;
    return first;
  }
  const start = cursor.pos;
  while (cursor.pos < cursor.src.length && /[A-Za-z]/.test(cursor.src[cursor.pos] ?? "")) {
    cursor.pos += 1;
  }
  return cursor.src.slice(start, cursor.pos);
}

function renderEnvironment(cursor: Cursor, envName: string, body: string, depth: number): ReactNode {
  const rawRows = body.split(/\\\\/);
  const trNodes = rawRows
    .map((r) => r.trim())
    .filter((r) => r.length > 0)
    .map((rowText) => {
      const cells = rowText.split("&").map((cell) =>
        mNode("mtd", nextKey(cursor, "td"), parseSubExpr(cursor, cell.trim(), depth + 1)),
      );
      return mNode("mtr", nextKey(cursor, "tr"), cells);
    });
  const table = mNode("mtable", nextKey(cursor, "tbl"), trNodes);
  if (envName === "pmatrix") {
    return mNode("mrow", nextKey(cursor, "pm"), [
      mNode("mo", nextKey(cursor, "lp"), "("),
      table,
      mNode("mo", nextKey(cursor, "rp"), ")"),
    ]);
  }
  if (envName === "bmatrix") {
    return mNode("mrow", nextKey(cursor, "bm"), [
      mNode("mo", nextKey(cursor, "lb"), "["),
      table,
      mNode("mo", nextKey(cursor, "rb"), "]"),
    ]);
  }
  if (envName === "vmatrix") {
    return mNode("mrow", nextKey(cursor, "vm"), [
      mNode("mo", nextKey(cursor, "lv"), "|"),
      table,
      mNode("mo", nextKey(cursor, "rv"), "|"),
    ]);
  }
  if (envName === "Bmatrix" || envName === "cases") {
    return mNode("mrow", nextKey(cursor, "cs"), [
      mNode("mo", nextKey(cursor, "lc"), "{"),
      table,
      ...(envName === "Bmatrix" ? [mNode("mo", nextKey(cursor, "rc"), "}")] : []),
    ]);
  }
  return table;
}

function unescapeLatexText(raw: string): string {
  return raw
    .replace(/\\([%${}&_#])/g, "$1")
    .replace(/\\ /g, " ");
}

function parseAtom(cursor: Cursor, depth: number): { readonly node: ReactNode; readonly isBigOp: boolean } | null {
  skipWhitespace(cursor);
  if (cursor.pos >= cursor.src.length) {
    return null;
  }
  if (depth >= MAX_MATH_DEPTH) {
    const rest = cursor.src.slice(cursor.pos);
    cursor.pos = cursor.src.length;
    return { node: mNode("mtext", nextKey(cursor, "txt"), rest), isBigOp: false };
  }

  const ch = cursor.src[cursor.pos] ?? "";
  if (ch === "{") {
    const inner = readBracedRaw(cursor);
    return { node: parseSubExpr(cursor, inner, depth + 1), isBigOp: false };
  }

  if (ch === "\\") {
    cursor.pos += 1;
    const cmd = readCommandName(cursor);
    if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac") {
      const num = parseSubExpr(cursor, readBracedRaw(cursor), depth + 1);
      const den = parseSubExpr(cursor, readBracedRaw(cursor), depth + 1);
      return { node: mNode("mfrac", nextKey(cursor, "frac"), [num, den]), isBigOp: false };
    }
    if (cmd === "sqrt") {
      const optIndex = readOptionalBracketRaw(cursor);
      const radicand = parseSubExpr(cursor, readBracedRaw(cursor), depth + 1);
      if (optIndex !== null && optIndex.trim().length > 0) {
        const indexNode = parseSubExpr(cursor, optIndex, depth + 1);
        return { node: mNode("mroot", nextKey(cursor, "mroot"), [radicand, indexNode]), isBigOp: false };
      }
      return { node: mNode("msqrt", nextKey(cursor, "sqrt"), radicand), isBigOp: false };
    }
    if (cmd === "text" || cmd === "textrm" || cmd === "textup") {
      const raw = unescapeLatexText(readBracedRaw(cursor));
      return { node: mNode("mtext", nextKey(cursor, "text"), raw), isBigOp: false };
    }
    if (cmd === "mathrm" || cmd === "operatorname") {
      const raw = unescapeLatexText(readBracedRaw(cursor));
      return { node: mNode("mi", nextKey(cursor, "rm"), raw, { mathvariant: "normal" }), isBigOp: false };
    }
    if (cmd === "mathbf" || cmd === "boldsymbol") {
      const raw = unescapeLatexText(readBracedRaw(cursor));
      return { node: mNode("mi", nextKey(cursor, "bf"), raw, { mathvariant: "bold" }), isBigOp: false };
    }
    if (cmd === "mathit") {
      const raw = unescapeLatexText(readBracedRaw(cursor));
      return { node: mNode("mi", nextKey(cursor, "it"), raw, { mathvariant: "italic" }), isBigOp: false };
    }
    if (cmd === "mathbb") {
      const raw = readBracedRaw(cursor).trim();
      const mapped = BLACKBOARD_MAP[raw] ?? raw;
      return { node: mNode("mi", nextKey(cursor, "bb"), mapped), isBigOp: false };
    }
    if (cmd === "left" || cmd === "right") {
      skipWhitespace(cursor);
      const nextCh = cursor.src[cursor.pos] ?? "";
      if (nextCh === ".") {
        cursor.pos += 1;
        return { node: mNode("mo", nextKey(cursor, "nul"), ""), isBigOp: false };
      }
      if (nextCh === "\\") {
        cursor.pos += 1;
        const delim = readCommandName(cursor);
        const symbol = GREEK_AND_SYMBOLS[delim]?.ch ?? (delim === "{" || delim === "}" ? delim : delim);
        return { node: mNode("mo", nextKey(cursor, "dlm"), symbol), isBigOp: false };
      }
      cursor.pos += nextCh.length;
      return { node: mNode("mo", nextKey(cursor, "dlm"), nextCh), isBigOp: false };
    }
    if (cmd === "begin") {
      const envName = readBracedRaw(cursor).trim();
      const closeMarker = `\\end{${envName}}`;
      const endIdx = cursor.src.indexOf(closeMarker, cursor.pos);
      if (endIdx === -1) {
        return { node: mNode("mtext", nextKey(cursor, "env"), `\\begin{${envName}}`), isBigOp: false };
      }
      const body = cursor.src.slice(cursor.pos, endIdx);
      cursor.pos = endIdx + closeMarker.length;
      return { node: renderEnvironment(cursor, envName, body, depth + 1), isBigOp: false };
    }
    if (cmd === "quad") {
      return { node: mNode("mspace", nextKey(cursor, "sp"), null, { width: "1em" }), isBigOp: false };
    }
    if (cmd === "qquad") {
      return { node: mNode("mspace", nextKey(cursor, "sp"), null, { width: "2em" }), isBigOp: false };
    }
    if (cmd === "," || cmd === ";" || cmd === ":" || cmd === " ") {
      return { node: mNode("mspace", nextKey(cursor, "sp"), null, { width: "0.25em" }), isBigOp: false };
    }
    if (cmd === "!") {
      return { node: mNode("mspace", nextKey(cursor, "sp"), null, { width: "0" }), isBigOp: false };
    }
    if (cmd === "{" || cmd === "}" || cmd === "%" || cmd === "$" || cmd === "&" || cmd === "_") {
      return { node: mNode("mo", nextKey(cursor, "esc"), cmd), isBigOp: false };
    }
    if (cmd === "\\") {
      return { node: mNode("mo", nextKey(cursor, "br"), " "), isBigOp: false };
    }
    const accent = ACCENT_MAP[cmd];
    if (accent !== undefined) {
      const base = parseSubExpr(cursor, readBracedRaw(cursor), depth + 1);
      const tag = cmd === "underline" ? "munder" : "mover";
      return {
        node: mNode(tag, nextKey(cursor, "acc"), [
          base,
          mNode("mo", nextKey(cursor, "accm"), accent, { accent: "true" }),
        ]),
        isBigOp: false,
      };
    }
    const bigOp = BIG_OPERATORS[cmd];
    if (bigOp !== undefined) {
      return {
        node: mNode("mo", nextKey(cursor, "big"), bigOp, { largeop: "true" }),
        isBigOp: true,
      };
    }
    const sym = GREEK_AND_SYMBOLS[cmd];
    if (sym !== undefined) {
      return { node: mNode(sym.tag, nextKey(cursor, "sym"), sym.ch), isBigOp: false };
    }
    if (FUNCTION_NAMES.has(cmd)) {
      return { node: mNode("mi", nextKey(cursor, "fn"), cmd, { mathvariant: "normal" }), isBigOp: false };
    }
    return { node: mNode("mi", nextKey(cursor, "cmd"), `\\${cmd}`), isBigOp: false };
  }

  if (/[0-9]/.test(ch)) {
    const start = cursor.pos;
    while (cursor.pos < cursor.src.length && /[0-9.]/.test(cursor.src[cursor.pos] ?? "")) {
      cursor.pos += 1;
    }
    return { node: mNode("mn", nextKey(cursor, "num"), cursor.src.slice(start, cursor.pos)), isBigOp: false };
  }

  if (/[A-Za-z]/.test(ch)) {
    cursor.pos += 1;
    return { node: mNode("mi", nextKey(cursor, "id"), ch), isBigOp: false };
  }

  cursor.pos += 1;
  return { node: mNode("mo", nextKey(cursor, "op"), ch), isBigOp: false };
}

function parseSequence(cursor: Cursor, depth: number, stopAtBrace: boolean): ReactNode[] {
  const nodes: ReactNode[] = [];
  while (cursor.pos < cursor.src.length) {
    skipWhitespace(cursor);
    if (cursor.pos >= cursor.src.length) break;
    if (stopAtBrace && cursor.src[cursor.pos] === "}") break;

    const atom = parseAtom(cursor, depth);
    if (atom === null) break;

    let sub: ReactNode | null = null;
    let sup: ReactNode | null = null;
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
      nodes.push(
        mNode(useUnderOver ? "munderover" : "msubsup", nextKey(cursor, "ss"), [
          atom.node,
          sub,
          sup,
        ]),
      );
    } else if (sub !== null) {
      nodes.push(mNode(useUnderOver ? "munder" : "msub", nextKey(cursor, "sub"), [atom.node, sub]));
    } else if (sup !== null) {
      nodes.push(mNode(useUnderOver ? "mover" : "msup", nextKey(cursor, "sup"), [atom.node, sup]));
    } else {
      nodes.push(atom.node);
    }
  }
  return nodes;
}

export interface SafeMathProps {
  readonly tex: string;
  readonly display: boolean;
}

/**
 * Pure-React native MathML LaTeX renderer: zero dangerouslySetInnerHTML,
 * zero inline style attributes, zero external fonts/CDNs (strict CSP compliant).
 */
export const SafeMath = memo(function SafeMath({ tex, display }: SafeMathProps): ReactElement {
  const trimmed = tex.trim().slice(0, MAX_MATH_CHARS);
  const cursor: Cursor = { src: trimmed, pos: 0, seq: 0, display };
  const children = parseSequence(cursor, 0, false);
  const semanticTree = mNode("semantics", nextKey(cursor, "sem"), [
    wrapRow(cursor, children),
    mNode("annotation", nextKey(cursor, "ann"), trimmed, { encoding: "application/x-tex" }),
  ]);
  const mathEl = createElement(
    "math",
    {
      display: display ? "block" : "inline",
      className: display ? "md-math-display" : "md-math-inline",
    },
    semanticTree,
  );
  if (!display) {
    return mathEl;
  }
  return <div className="md-math-block">{mathEl}</div>;
});
