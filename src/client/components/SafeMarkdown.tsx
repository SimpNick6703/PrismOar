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

function isTableSeparator(line: string): boolean {
  return /^\|?[\s:-]+\|[\s|:-]+\|?$/.test(line.trim());
}

function splitTableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

/**
 * Lightweight XSS-safe Markdown renderer (zero dangerouslySetInnerHTML).
 * Formats headings, bold text, inline code, tables, bullet lists, ordered lists, and paragraphs.
 */
export function SafeMarkdown({ text }: SafeMarkdownProps): ReactElement {
  const normalized = text
    .replace(/\s+(#{2,3}\s+)/g, "\n$1")
    .replace(/\s+-\s+(?=\*\*|[A-Z0-9])/g, "\n- ");

  const lines = normalized.split(/\r?\n/);
  const blocks: ReactNode[] = [];
  let listItems: string[] = [];
  let orderedItems: string[] = [];

  function flushLists(key: string): void {
    if (listItems.length > 0) {
      blocks.push(
        <ul key={`${key}-ul`} className="md-list">
          {listItems.map((item, i) => (
            <li key={`${key}-li-${i}`}>{renderInline(item, `${key}-ul-${i}`)}</li>
          ))}
        </ul>,
      );
      listItems = [];
    }
    if (orderedItems.length > 0) {
      blocks.push(
        <ol key={`${key}-ol`} className="md-list">
          {orderedItems.map((item, i) => (
            <li key={`${key}-oli-${i}`}>{renderInline(item, `${key}-ol-${i}`)}</li>
          ))}
        </ol>,
      );
      orderedItems = [];
    }
  }

  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i] ?? "";
    const line = rawLine.trim();

    if (line.length === 0) {
      flushLists(`blk-${i}`);
      i += 1;
      continue;
    }

    // Markdown pipe table detection: header line + separator line (|---|---|) + rows
    const nextLine = (lines[i + 1] ?? "").trim();
    if (line.includes("|") && nextLine.length > 0 && isTableSeparator(nextLine)) {
      flushLists(`tbl-${i}`);
      const headers = splitTableCells(line);
      const rows: string[][] = [];
      let r = i + 2;
      while (r < lines.length) {
        const rowLine = (lines[r] ?? "").trim();
        if (rowLine.length === 0 || !rowLine.includes("|")) {
          break;
        }
        rows.push(splitTableCells(rowLine));
        r += 1;
      }
      blocks.push(
        <div key={`tbl-wrap-${i}`} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {headers.map((h, hi) => (
                  <th key={`th-${i}-${hi}`}>{renderInline(h, `th-${i}-${hi}`)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr key={`tr-${i}-${ri}`}>
                  {headers.map((_, ci) => (
                    <td key={`td-${i}-${ri}-${ci}`}>
                      {renderInline(row[ci] ?? "", `td-${i}-${ri}-${ci}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      i = r;
      continue;
    }

    if (line.startsWith("### ")) {
      flushLists(`h4-${i}`);
      blocks.push(
        <h4 key={`h4-${i}`} className="md-heading">
          {renderInline(line.slice(4), `h4-${i}`)}
        </h4>,
      );
      i += 1;
      continue;
    }
    if (line.startsWith("## ")) {
      flushLists(`h3-${i}`);
      blocks.push(
        <h3 key={`h3-${i}`} className="md-heading">
          {renderInline(line.slice(3), `h3-${i}`)}
        </h3>,
      );
      i += 1;
      continue;
    }
    if (line.startsWith("# ")) {
      flushLists(`h2-${i}`);
      blocks.push(
        <h3 key={`h2-${i}`} className="md-heading">
          {renderInline(line.slice(2), `h2-${i}`)}
        </h3>,
      );
      i += 1;
      continue;
    }
    if (line.startsWith("- ") || line.startsWith("* ")) {
      orderedItems = [];
      listItems.push(line.slice(2));
      i += 1;
      continue;
    }
    const orderedMatch = /^\d+\.\s+(.+)$/.exec(line);
    if (orderedMatch !== null && orderedMatch[1] !== undefined) {
      if (listItems.length > 0) {
        flushLists(`sw-${i}`);
      }
      orderedItems.push(orderedMatch[1]);
      i += 1;
      continue;
    }

    flushLists(`p-${i}`);
    blocks.push(
      <p key={`p-${i}`} className="md-para">
        {renderInline(line, `p-${i}`)}
      </p>,
    );
    i += 1;
  }
  flushLists("end");

  return <div className="md-prose">{blocks}</div>;
}
