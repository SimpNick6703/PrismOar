import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SafeMarkdown } from "../../src/client/components/SafeMarkdown.js";

function renderMd(text: string): string {
  return renderToStaticMarkup(createElement(SafeMarkdown, { text }));
}

describe("SafeMarkdown stateful parser", () => {
  it("preserves ordered list items before an unordered list transition", () => {
    const html = renderMd("1. First step\n2. Second step\n- Sub-item A\n- Sub-item B");
    expect(html).toContain("<ol class=\"md-list\">");
    expect(html).toContain("<li>First step</li>");
    expect(html).toContain("<li>Second step</li>");
    expect(html).toContain("<ul class=\"md-list\">");
    expect(html).toContain("<li>Sub-item A</li>");
    expect(html).toContain("<li>Sub-item B</li>");
  });

  it("keeps hyphenated prose and arithmetic expressions as paragraphs without stray lists", () => {
    const html = renderMd("Cost - USD 5 per million tokens.\n10 - 5 = 5");
    expect(html).not.toContain("<ul");
    expect(html).toContain("<p class=\"md-para\">Cost - USD 5 per million tokens.</p>");
    expect(html).toContain("<p class=\"md-para\">10 - 5 = 5</p>");
  });

  it("renders headings # through #### only at line start", () => {
    const html = renderMd(
      "# Top Heading\n## Section\n### Subsection\n#### Detail\nNot a ## heading in prose",
    );
    expect(html).toContain("<h2 class=\"md-heading\">Top Heading</h2>");
    expect(html).toContain("<h3 class=\"md-heading\">Section</h3>");
    expect(html).toContain("<h4 class=\"md-heading\">Subsection</h4>");
    expect(html).toContain("<h5 class=\"md-heading\">Detail</h5>");
    expect(html).toContain("<p class=\"md-para\">Not a ## heading in prose</p>");
  });

  it("renders 1-column tables and multi-column tables with inline code and escaped pipes", () => {
    const oneCol = renderMd("| Metric |\n|---|\n| Latency |");
    expect(oneCol).toContain('<div class="scrollable-region md-table-wrap" tabindex="0" role="region" aria-label="Markdown table">');
    expect(oneCol).toContain("<table class=\"md-table\">");
    expect(oneCol).toContain("<th scope=\"col\">Metric</th>");
    expect(oneCol).toContain("<td>Latency</td>");

    const multiCol = renderMd(
      "| Item | Price - USD | Expression |\n|---|---:|---|\n| A \\| B | 10 - 5 | `x | y` |",
    );
    expect(multiCol).toContain("<th scope=\"col\">Price - USD</th>");
    expect(multiCol).toContain("<td>A | B</td>");
    expect(multiCol).toContain("<td>10 - 5</td>");
    expect(multiCol).toContain("<td><code class=\"md-code\">x | y</code></td>");
  });

  it("rejects table separators that contain no hyphens", () => {
    const html = renderMd("| A | B |\n| : | : |\n| 1 | 2 |");
    expect(html).not.toContain("<table");
  });

  it("renders closed and unclosed fenced code blocks verbatim without parsing markdown inside", () => {
    const closed = renderMd("```ts\n## not a heading\nconst x = 10 - 5;\n```\nAfter");
    expect(closed).toContain(
      '<pre class="scrollable-region md-code-block" tabindex="0" role="region" aria-label="Code snippet"><code>## not a heading\nconst x = 10 - 5;</code></pre>',
    );
    expect(closed).toContain("<p class=\"md-para\">After</p>");

    const unclosed = renderMd("```\nline one\n- not a list");
    expect(unclosed).toContain(
      '<pre class="scrollable-region md-code-block" tabindex="0" role="region" aria-label="Code snippet"><code>line one\n- not a list</code></pre>',
    );
  });

  it("renders inline code, bold with inner asterisks, italic, and unmatched delimiters safely", () => {
    const html = renderMd(
      "Use `**raw**` with **2 * 3 = 6** and *italic* plus 2 * 3 * 4 and **unmatched",
    );
    expect(html).toContain("<code class=\"md-code\">**raw**</code>");
    expect(html).toContain("<strong>2 * 3 = 6</strong>");
    expect(html).toContain("<em>italic</em>");
    expect(html).toContain("plus 2 * 3 * 4 and **unmatched");
  });

  it("escapes raw HTML tags safely without dangerouslySetInnerHTML", () => {
    const html = renderMd("<script>alert(1)</script> **<b>safe</b>**");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("<strong>&lt;b&gt;safe&lt;/b&gt;</strong>");
  });
});
