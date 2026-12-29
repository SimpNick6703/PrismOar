import {
  lazy,
  memo,
  Suspense,
  type ComponentType,
  type ReactElement,
  type ReactNode,
} from "react";
import type { SafeMathProps } from "./SafeMath.js";
import { ScrollableRegion } from "./ScrollableRegion.js";
import { parseMarkdown, type InlineNode, type MarkdownBlock } from "./markdown-parser.js";

let resolvedSafeMath: ComponentType<SafeMathProps> | null = null;

const LazySafeMath = lazy(() =>
  import("./SafeMath.js").then((mod) => {
    resolvedSafeMath = mod.SafeMath;
    return { default: mod.SafeMath };
  }),
);

export async function preloadSafeMath(): Promise<void> {
  if (resolvedSafeMath !== null) {
    return;
  }
  const mod = await import("./SafeMath.js");
  resolvedSafeMath = mod.SafeMath;
}

function MathFallback({ tex, display }: SafeMathProps): ReactElement {
  if (display) {
    return (
      <ScrollableRegion className="md-math-block" label="Mathematical equation">
        <code className="md-code">{tex}</code>
      </ScrollableRegion>
    );
  }
  return <code className="md-code">{tex}</code>;
}

function MathNode({ tex, display }: SafeMathProps): ReactElement {
  if (resolvedSafeMath !== null) {
    const SyncSafeMath = resolvedSafeMath;
    return <SyncSafeMath tex={tex} display={display} />;
  }
  return (
    <Suspense fallback={<MathFallback tex={tex} display={display} />}>
      <LazySafeMath tex={tex} display={display} />
    </Suspense>
  );
}

function renderInlineNodes(nodes: readonly InlineNode[], keyPrefix: string): ReactNode[] {
  return nodes.map((node, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (node.kind) {
      case "text":
        return node.value;
      case "code":
        return (
          <code key={key} className="md-code">
            {node.value}
          </code>
        );
      case "math":
        return <MathNode key={key} tex={node.tex} display={node.display} />;
      case "strong":
        return <strong key={key}>{renderInlineNodes(node.children, `${key}-b`)}</strong>;
      case "em":
        return <em key={key}>{renderInlineNodes(node.children, `${key}-i`)}</em>;
    }
  });
}

export function renderMarkdownBlock(block: MarkdownBlock, idx: number): ReactElement {
  switch (block.kind) {
    case "code":
      return (
        <ScrollableRegion
          key={`code-${idx}`}
          as="pre"
          className="md-code-block"
          label="Code snippet"
        >
          <code>{block.code}</code>
        </ScrollableRegion>
      );
    case "math":
      return <MathNode key={`math-${idx}`} tex={block.tex} display={true} />;
    case "table":
      return (
        <ScrollableRegion
          key={`tbl-wrap-${idx}`}
          className="md-table-wrap"
          label="Markdown table"
        >
          <table className="md-table">
            <thead>
              <tr>
                {block.headers.map((headerNodes, hi) => (
                  <th key={`th-${idx}-${hi}`} scope="col">
                    {renderInlineNodes(headerNodes, `th-${idx}-${hi}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, ri) => (
                <tr key={`tr-${idx}-${ri}`}>
                  {row.map((cellNodes, ci) => (
                    <td key={`td-${idx}-${ri}-${ci}`}>
                      {renderInlineNodes(cellNodes, `td-${idx}-${ri}-${ci}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollableRegion>
      );
    case "heading": {
      const content = renderInlineNodes(block.children, `h${block.level}-${idx}`);
      if (block.level === 2) {
        return (
          <h2 key={`h2-${idx}`} className="md-heading">
            {content}
          </h2>
        );
      }
      if (block.level === 3) {
        return (
          <h3 key={`h3-${idx}`} className="md-heading">
            {content}
          </h3>
        );
      }
      if (block.level === 4) {
        return (
          <h4 key={`h4-${idx}`} className="md-heading">
            {content}
          </h4>
        );
      }
      return (
        <h5 key={`h5-${idx}`} className="md-heading">
          {content}
        </h5>
      );
    }
    case "ul":
      return (
        <ul key={`ul-${idx}`} className="md-list">
          {block.items.map((itemNodes, li) => (
            <li key={`li-${idx}-${li}`}>{renderInlineNodes(itemNodes, `ul-${idx}-${li}`)}</li>
          ))}
        </ul>
      );
    case "ol":
      return (
        <ol key={`ol-${idx}`} className="md-list">
          {block.items.map((itemNodes, li) => (
            <li key={`oli-${idx}-${li}`}>{renderInlineNodes(itemNodes, `ol-${idx}-${li}`)}</li>
          ))}
        </ol>
      );
    case "paragraph":
      return (
        <p key={`p-${idx}`} className="md-para">
          {renderInlineNodes(block.children, `p-${idx}`)}
        </p>
      );
  }
}

export interface MemoMarkdownBlockProps {
  readonly block: MarkdownBlock;
  readonly blockIndex: number;
}

export const MemoMarkdownBlock = memo(function MemoMarkdownBlock({
  block,
  blockIndex,
}: MemoMarkdownBlockProps): ReactElement {
  return renderMarkdownBlock(block, blockIndex);
});

export interface SafeMarkdownProps {
  readonly text: string;
}

/**
 * Lightweight XSS-safe Markdown renderer (zero dangerouslySetInnerHTML).
 * Formats headings, bold/italic text, inline code, fenced code blocks, tables,
 * bullet lists, ordered lists, math, and paragraphs, lazily loading SafeMath
 * only when math delimiters are present.
 */
export const SafeMarkdown = memo(function SafeMarkdown({ text }: SafeMarkdownProps): ReactElement {
  const { blocks } = parseMarkdown(text);
  return (
    <div className="md-prose">{blocks.map((block, idx) => renderMarkdownBlock(block, idx))}</div>
  );
});
