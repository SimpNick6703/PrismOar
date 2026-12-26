import { type ReactElement, type ReactNode } from "react";

interface SafeMarkdownProps {
  readonly text: string;
}

function renderInline(line: string, keyPrefix: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null = tokenRe.exec(line);
  let idx = 0;

  while (match !== null) {
    if (match.index > lastIndex) {
      parts.push(line.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**")) {
      parts.push(<strong key={`${keyPrefix}-b-${idx}`}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith("`") && token.endsWith("`")) {
      parts.push(
        <code key={`${keyPrefix}-c-${idx}`} className="md-code">
          {token.slice(1, -1)}
        </code>,
      );
    }
    lastIndex = match.index + token.length;
    idx += 1;
    match = tokenRe.exec(line);
  }
  if (lastIndex < line.length) {
    parts.push(line.slice(lastIndex));
  }
  return parts;
}

/**
 * Lightweight XSS-safe Markdown renderer (zero dangerouslySetInnerHTML).
 * Formats headings, bold text, inline code, bullet lists, and paragraphs cleanly.
 */
export function SafeMarkdown({ text }: SafeMarkdownProps): ReactElement {
  // Handle single-line responses containing inline "## Heading" or " - item" nicely
  const normalized = text
    .replace(/\s+(#{2,3}\s+)/g, "\n$1")
    .replace(/\s+-\s+(?=\*\*|[A-Z0-9])/g, "\n- ");

  const lines = normalized.split(/\r?\n/);
  const blocks: ReactNode[] = [];
  let listItems: string[] = [];

  function flushList(key: string): void {
    if (listItems.length === 0) {
      return;
    }
    blocks.push(
      <ul key={key} className="md-list">
        {listItems.map((item, i) => (
          <li key={`${key}-li-${i}`}>{renderInline(item, `${key}-${i}`)}</li>
        ))}
      </ul>,
    );
    listItems = [];
  }

  lines.forEach((rawLine, idx) => {
    const line = rawLine.trim();
    if (line.length === 0) {
      flushList(`ul-${idx}`);
      return;
    }
    if (line.startsWith("### ")) {
      flushList(`ul-${idx}`);
      blocks.push(
        <h4 key={`h4-${idx}`} className="md-heading">
          {renderInline(line.slice(4), `h4-${idx}`)}
        </h4>,
      );
      return;
    }
    if (line.startsWith("## ")) {
      flushList(`ul-${idx}`);
      blocks.push(
        <h3 key={`h3-${idx}`} className="md-heading">
          {renderInline(line.slice(3), `h3-${idx}`)}
        </h3>,
      );
      return;
    }
    if (line.startsWith("- ") || line.startsWith("* ")) {
      listItems.push(line.slice(2));
      return;
    }
    flushList(`ul-${idx}`);
    blocks.push(
      <p key={`p-${idx}`} className="md-para">
        {renderInline(line, `p-${idx}`)}
      </p>,
    );
  });
  flushList("ul-end");

  return <div className="md-prose">{blocks}</div>;
}
