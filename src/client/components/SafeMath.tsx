import { createElement, memo, type ReactElement, type ReactNode } from "react";
import { ScrollableRegion } from "./ScrollableRegion.js";
import { parseLatexToMathMl, type MathAttrs, type MathNode } from "./math-parser.js";

function mNode(tag: string, key: string, children: ReactNode, attrs?: MathAttrs): ReactElement {
  if (attrs === undefined) {
    return createElement(tag, { key }, children);
  }
  return createElement(tag, Object.assign({ key }, attrs), children);
}

function renderMathNode(node: MathNode, key: string): ReactElement {
  if (node.children === null || typeof node.children === "string") {
    return mNode(node.tag, key, node.children, node.attrs);
  }
  const renderedChildren = node.children.map((child, idx) =>
    renderMathNode(child, `${key}-${idx}`),
  );
  return mNode(node.tag, key, renderedChildren, node.attrs);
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
  const { trimmed, root } = parseLatexToMathMl(tex, display);
  const semanticTree = mNode("semantics", "sem", [
    renderMathNode(root, "r"),
    mNode("annotation", "ann", trimmed, { encoding: "application/x-tex" }),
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
  return (
    <ScrollableRegion className="md-math-block" label="Mathematical equation">
      {mathEl}
    </ScrollableRegion>
  );
});
