import { memo, type ReactElement, type ReactNode } from "react";
import { SafeMath } from "./SafeMath.js";
import { ScrollableRegion } from "./ScrollableRegion.js";

interface SafeMarkdownProps {
  readonly text: string;
}

function renderInline(line: string, keyPrefix: string): ReactNode[] {
  const parts: ReactNode[] = [];
  let pos = 0;
  let textStart = 0;
  let idx = 0;

  function flushText(end: number): void {
    if (end > textStart) {
      parts.push(line.slice(textStart, end));
    }
  }

  while (pos < line.length) {
    const ch = line[pos];
    if (ch === "`") {
      const close = line.indexOf("`", pos + 1);
      if (close > pos + 1) {
        flushText(pos);
        parts.push(
          <code key={`${keyPrefix}-c-${idx}`} className="md-code">
            {line.slice(pos + 1, close)}
          </code>,
        );
        idx += 1;
        pos = close + 1;
        textStart = pos;
        continue;
      }
      pos += 1;
      continue;
    }

    if (ch === "\\" && line[pos + 1] === "(") {
      const close = line.indexOf("\\)", pos + 2);
      if (close > pos + 2) {
        flushText(pos);
        parts.push(
          <SafeMath key={`${keyPrefix}-m-${idx}`} tex={line.slice(pos + 2, close)} display={false} />,
        );
        idx += 1;
        pos = close + 2;
        textStart = pos;
        continue;
      }
      pos += 2;
      continue;
    }

    if (ch === "$" && line[pos - 1] !== "\\" && line[pos + 1] !== "$") {
      const afterOpen = line[pos + 1];
      if (afterOpen !== undefined && !/\s/.test(afterOpen)) {
        let close = line.indexOf("$", pos + 1);
        while (close !== -1 && line[close - 1] === "\\") {
          close = line.indexOf("$", close + 1);
        }
        const beforeClose = close > pos + 1 ? line[close - 1] : undefined;
        const afterClose = close > pos + 1 ? line[close + 1] : undefined;
        if (
          close > pos + 1 &&
          beforeClose !== undefined &&
          !/\s/.test(beforeClose) &&
          !line.slice(pos + 1, close).includes("`") &&
          (afterClose === undefined || !/[0-9]/.test(afterClose))
        ) {
          flushText(pos);
          parts.push(
            <SafeMath key={`${keyPrefix}-mi-${idx}`} tex={line.slice(pos + 1, close)} display={false} />,
          );
          idx += 1;
          pos = close + 1;
          textStart = pos;
          continue;
        }
      }
      pos += 1;
      continue;
    }

    if (ch === "*" && line[pos + 1] === "*") {
      const close = line.indexOf("**", pos + 2);
      if (close > pos + 2) {
        flushText(pos);
        parts.push(
          <strong key={`${keyPrefix}-b-${idx}`}>
            {line.slice(pos + 2, close)}
          </strong>,
        );
        idx += 1;
        pos = close + 2;
        textStart = pos;
        continue;
      }
      pos += 2;
      continue;
    }

    if (ch === "*") {
      const nextCh = line[pos + 1];
      if (nextCh !== undefined && nextCh !== " " && nextCh !== "*") {
        let close = line.indexOf("*", pos + 1);
        while (close !== -1 && (line[close - 1] === " " || line[close + 1] === "*")) {
          close = line.indexOf("*", close + 1);
        }
        if (close > pos + 1) {
          flushText(pos);
          parts.push(
            <em key={`${keyPrefix}-i-${idx}`}>
              {line.slice(pos + 1, close)}
            </em>,
          );
          idx += 1;
          pos = close + 1;
          textStart = pos;
          continue;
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

function splitTableCells(line: string): string[] {
  const trimmed = line.trim();
  const segments: string[] = [];
  let current = "";
  let inCode = false;
  let endedWithPipe = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i] ?? "";
    if (!inCode && ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
      endedWithPipe = false;
      continue;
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

  let startIdx = 0;
  let endIdx = segments.length;
  if (trimmed.startsWith("|") && segments[0] === "") {
    startIdx = 1;
  }
  if (endedWithPipe && endIdx > startIdx && segments[endIdx - 1] === "") {
    endIdx -= 1;
  }

  return segments.slice(startIdx, endIdx).map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) {
    return false;
  }
  const cells = splitTableCells(trimmed);
  if (cells.length === 0) {
    return false;
  }
  return cells.every((cell) => /^:?-{1,}:?$/.test(cell));
}

function isOpeningFence(trimmedLine: string): boolean {
  return /^```[^`]*$/.test(trimmedLine);
}

function isClosingFence(trimmedLine: string): boolean {
  return /^```\s*$/.test(trimmedLine);
}

/**
 * Lightweight XSS-safe Markdown renderer (zero dangerouslySetInnerHTML).
 * Formats headings, bold/italic text, inline code, fenced code blocks, tables,
 * bullet lists, ordered lists, and paragraphs using a stateful line-by-line parser.
 */
export const SafeMarkdown = memo(function SafeMarkdown({ text }: SafeMarkdownProps): ReactElement {
  const lines = text.split(/\r?\n/);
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

    if (isOpeningFence(line)) {
      flushLists(`code-${i}`);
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
      blocks.push(
        <ScrollableRegion
          key={`code-${i}`}
          as="pre"
          className="md-code-block"
          label="Code snippet"
        >
          <code>{codeLines.join("\n")}</code>
        </ScrollableRegion>,
      );
      i = c;
      continue;
    }

    // Display math blocks: $$...$$ or \[...\] (single-line or multi-line).
    if (line.startsWith("$$")) {
      flushLists(`math-${i}`);
      if (line.length > 4 && line.endsWith("$$")) {
        blocks.push(
          <SafeMath key={`math-${i}`} tex={line.slice(2, -2)} display={true} />,
        );
        i += 1;
        continue;
      }
      const mathLines: string[] = [];
      const firstBody = line.slice(2).trim();
      if (firstBody.length > 0) {
        mathLines.push(firstBody);
      }
      let m = i + 1;
      while (m < lines.length) {
        const mathLine = (lines[m] ?? "").trim();
        if (mathLine.endsWith("$$")) {
          const beforeEnd = mathLine.slice(0, -2).trim();
          if (beforeEnd.length > 0) {
            mathLines.push(beforeEnd);
          }
          m += 1;
          break;
        }
        mathLines.push(lines[m] ?? "");
        m += 1;
      }
      blocks.push(
        <SafeMath key={`math-${i}`} tex={mathLines.join("\n")} display={true} />,
      );
      i = m;
      continue;
    }

    if (line.startsWith("\\[")) {
      flushLists(`mathb-${i}`);
      if (line.length > 4 && line.endsWith("\\]")) {
        blocks.push(
          <SafeMath key={`mathb-${i}`} tex={line.slice(2, -2)} display={true} />,
        );
        i += 1;
        continue;
      }
      const mathLines: string[] = [];
      const firstBody = line.slice(2).trim();
      if (firstBody.length > 0) {
        mathLines.push(firstBody);
      }
      let m = i + 1;
      while (m < lines.length) {
        const mathLine = (lines[m] ?? "").trim();
        if (mathLine.endsWith("\\]")) {
          const beforeEnd = mathLine.slice(0, -2).trim();
          if (beforeEnd.length > 0) {
            mathLines.push(beforeEnd);
          }
          m += 1;
          break;
        }
        mathLines.push(lines[m] ?? "");
        m += 1;
      }
      blocks.push(
        <SafeMath key={`mathb-${i}`} tex={mathLines.join("\n")} display={true} />,
      );
      i = m;
      continue;
    }

    if (line.length === 0) {
      flushLists(`blk-${i}`);
      i += 1;
      continue;
    }

    // Markdown pipe table detection: header line + separator line (|---| or |---|---|) + rows
    const nextLine = (lines[i + 1] ?? "").trim();
    if (line.includes("|") && nextLine.length > 0 && isTableSeparator(nextLine)) {
      const headers = splitTableCells(line);
      if (headers.length > 0) {
        flushLists(`tbl-${i}`);
        const rows: string[][] = [];
        let r = i + 2;
        while (r < lines.length) {
          const rowLine = (lines[r] ?? "").trim();
          if (rowLine.length === 0 || !rowLine.includes("|") || isOpeningFence(rowLine)) {
            break;
          }
          rows.push(splitTableCells(rowLine));
          r += 1;
        }
        blocks.push(
          <ScrollableRegion
            key={`tbl-wrap-${i}`}
            className="md-table-wrap"
            label="Markdown table"
          >
            <table className="md-table">
              <thead>
                <tr>
                  {headers.map((h, hi) => (
                    <th key={`th-${i}-${hi}`} scope="col">
                      {renderInline(h, `th-${i}-${hi}`)}
                    </th>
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
          </ScrollableRegion>,
        );
        i = r;
        continue;
      }
    }

    if (line.startsWith("#### ")) {
      flushLists(`h5-${i}`);
      blocks.push(
        <h5 key={`h5-${i}`} className="md-heading">
          {renderInline(line.slice(5), `h5-${i}`)}
        </h5>,
      );
      i += 1;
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
        <h2 key={`h2-${i}`} className="md-heading">
          {renderInline(line.slice(2), `h2-${i}`)}
        </h2>,
      );
      i += 1;
      continue;
    }

    if (line.startsWith("- ") || line.startsWith("* ")) {
      if (orderedItems.length > 0) {
        flushLists(`sw-${i}`);
      }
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
});
