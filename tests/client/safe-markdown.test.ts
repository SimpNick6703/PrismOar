import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { preloadSafeMath, SafeMarkdown } from "../../src/client/components/SafeMarkdown.js";
import { parseMarkdown, splitTableCells } from "../../src/client/components/markdown-parser.js";

function renderMd(text: string): string {
  return renderToStaticMarkup(createElement(SafeMarkdown, { text }));
}

describe("SafeMarkdown stateful parser", () => {
  it("renders a clean Suspense fallback for math before SafeMath is loaded and avoids math on plain text", () => {
    const plainHtml = renderMd("Plain paragraph with **bold** text.");
    expect(plainHtml).not.toContain("<math");
    expect(plainHtml).toContain("<strong>bold</strong>");

    const fallbackHtml = renderMd("Formula $x^2 + 1$ here.");
    expect(fallbackHtml).toContain('<code class="md-code">x^2 + 1</code>');
    expect(fallbackHtml).not.toContain("scrollable-region");
    expect(fallbackHtml).not.toContain('tabindex="0"');
    expect(fallbackHtml).not.toContain("style=");

    const displayFallbackHtml = renderMd("$$\nx^2 + 1\n$$");
    expect(displayFallbackHtml).toContain(
      '<div class="scrollable-region md-math-block" tabindex="0" role="region" aria-label="Mathematical equation"><code class="md-code">x^2 + 1</code></div>',
    );
    expect(displayFallbackHtml).not.toContain("style=");
  });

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

  it("renders inline $$...$$ without leaking stray $ characters", async () => {
    await preloadSafeMath();
    const html = renderMd("Compute $$x^2 + 1$$ now.");
    expect(html).toContain('<math display="inline" class="md-math-inline">');
    expect(html).toContain("<msup><mi>x</mi><mn>2</mn></msup>");
    expect(html).not.toContain("Compute $<math");
    expect(html).not.toContain("</math>$");

    const multiInline = renderMd("$$a^2$$ and $$b^2$$");
    const mathCount = (multiInline.match(/<math /g) ?? []).length;
    expect(mathCount).toBe(2);
    expect(multiInline).not.toContain("$$");

    const displayBlock = renderMd("$$\na^2 + b^2 = c^2\n$$");
    expect(displayBlock).toContain(
      '<div class="scrollable-region md-math-block" tabindex="0" role="region" aria-label="Mathematical equation"><math display="block" class="md-math-display">',
    );
  });

  it("closes empty $$$$ and \\[\\] lines immediately without swallowing trailing paragraphs", async () => {
    await preloadSafeMath();
    const emptyDollar = renderMd("$$$$\n\nTrailing after empty dollar");
    expect(emptyDollar).toContain('<p class="md-para">Trailing after empty dollar</p>');
    expect(emptyDollar).not.toContain("<math");

    const emptyBracket = renderMd("\\[\\]\n\nTrailing after empty bracket");
    expect(emptyBracket).toContain('<p class="md-para">Trailing after empty bracket</p>');
    expect(emptyBracket).not.toContain("<math");
  });

  it("falls back to plain paragraphs for unclosed multi-line $$ and \\[ blocks", async () => {
    await preloadSafeMath();
    const unclosedDollar = renderMd("$$\nx + 1\n\nParagraph that must survive");
    expect(unclosedDollar).toContain('<p class="md-para">Paragraph that must survive</p>');
    expect(unclosedDollar).not.toContain("<math");

    const unclosedBracket = renderMd("\\[\ny + 2\n\nBracket paragraph that must survive");
    expect(unclosedBracket).toContain('<p class="md-para">Bracket paragraph that must survive</p>');
    expect(unclosedBracket).not.toContain("<math");
  });

  it("recurses inline parsing inside **bold** and *italic* with bounded depth", async () => {
    await preloadSafeMath();
    const html = renderMd(
      "**Bold with $x^2$ and `code`** and *italic with `fn()` and $y$* plus **outer *inner* end**",
    );
    expect(html).toContain("<strong>Bold with <math");
    expect(html).toContain('<code class="md-code">code</code></strong>');
    expect(html).toContain('<em>italic with <code class="md-code">fn()</code> and <math');
    expect(html).toContain("<strong>outer <em>inner</em> end</strong>");

    const deeplyNested = "**".repeat(20) + "deep" + "**".repeat(20);
    const deepHtml = renderMd(deeplyNested);
    expect(deepHtml).toContain("deep");
    expect(deepHtml).not.toContain("style=");
  });

  it("scans 9 KB unmatched inline asterisk lines in linear time without stalling", () => {
    const line = "*a ".repeat(3_000);
    const start = performance.now();
    const html = renderMd(line);
    const elapsedMs = performance.now() - start;

    expect(html).toContain("*a *a *a");
    expect(html).not.toContain("<em>");
    expect(elapsedMs).toBeLessThan(50);
  });

  it("preserves table columns and hasMath when cells contain pipes inside inline math spans", async () => {
    await preloadSafeMath();
    const md = [
      "| Expr | Meaning | Alt |",
      "|---|---|---|",
      "| $|x|$ | Absolute value | $$|a| + |b|$$ |",
      "| \\(|v|\\) | Norm | $5 |",
    ].join("\n");
    const parsed = parseMarkdown(md);
    expect(parsed.hasMath).toBe(true);
    const tableBlock = parsed.blocks[0];
    expect(tableBlock?.kind).toBe("table");
    if (tableBlock?.kind === "table") {
      expect(tableBlock.headers).toHaveLength(3);
      expect(tableBlock.rows).toHaveLength(2);
      expect(tableBlock.rows[0]?.[0]).toEqual([{ kind: "math", tex: "|x|", display: false }]);
      expect(tableBlock.rows[0]?.[1]).toEqual([{ kind: "text", value: "Absolute value" }]);
      expect(tableBlock.rows[0]?.[2]).toEqual([{ kind: "math", tex: "|a| + |b|", display: false }]);
      expect(tableBlock.rows[1]?.[0]).toEqual([{ kind: "math", tex: "|v|", display: false }]);
      expect(tableBlock.rows[1]?.[1]).toEqual([{ kind: "text", value: "Norm" }]);
      expect(tableBlock.rows[1]?.[2]).toEqual([{ kind: "text", value: "$5" }]);
    }

    const currencyTable = parseMarkdown("| Item | Cost | Tax |\n|---|---|---|\n| Book | $5 | $1 |");
    expect(currencyTable.hasMath).toBe(false);
    const currencyBlock = currencyTable.blocks[0];
    expect(currencyBlock?.kind).toBe("table");
    if (currencyBlock?.kind === "table") {
      expect(currencyBlock.rows[0]?.[1]).toEqual([{ kind: "text", value: "$5" }]);
      expect(currencyBlock.rows[0]?.[2]).toEqual([{ kind: "text", value: "$1" }]);
    }
  });

  it("parses ***bold italic*** cleanly, isolates $5 currency before $x^2$, and blocks intraword * emphasis", async () => {
    await preloadSafeMath();

    const boldItalic = renderMd("***bold italic***");
    expect(boldItalic).toContain("<strong><em>bold italic</em></strong>");
    expect(boldItalic).not.toContain("*");

    const currencyAndMath = parseMarkdown("Cost is $5 ($x^2$) today.");
    expect(currencyAndMath.hasMath).toBe(true);
    const para = currencyAndMath.blocks[0];
    expect(para?.kind).toBe("paragraph");
    if (para?.kind === "paragraph") {
      expect(para.children).toEqual([
        { kind: "text", value: "Cost is $5 (" },
        { kind: "math", tex: "x^2", display: false },
        { kind: "text", value: ") today." },
      ]);
    }

    const intraword = renderMd("Compute 2*3 + 4*5 and *hello 2*3 world*.");
    expect(intraword).toContain("Compute 2*3 + 4*5 and <em>hello 2*3 world</em>.");
  });

  it("skips paired inline code spans when scanning bold, italic, and bold-italic delimiters", () => {
    const boldWithCode = renderMd("**prefix `**` suffix**");
    expect(boldWithCode).toContain(
      '<strong>prefix <code class="md-code">**</code> suffix</strong>',
    );

    const italicWithCode = renderMd("*see `x*` here*");
    expect(italicWithCode).toContain(
      '<em>see <code class="md-code">x*</code> here</em>',
    );

    const italicLeadingCode = renderMd("*`x*` here*");
    expect(italicLeadingCode).toContain(
      '<em><code class="md-code">x*</code> here</em>',
    );

    const boldItalicWithCode = renderMd("***wrap `***` end***");
    expect(boldItalicWithCode).toContain(
      '<strong><em>wrap <code class="md-code">***</code> end</em></strong>',
    );
  });

  it("does not leak a literal asterisk into strong when triple asterisks are unmatched", () => {
    const html = renderMd("***bold** text");
    expect(html).toContain("<p class=\"md-para\">*<strong>bold</strong> text</p>");
    expect(html).not.toContain("<strong>*bold</strong>");
  });

  it("keeps lone backticks and empty backtick pairs literal when splitting table cells", () => {
    expect(splitTableCells("| ` | next | col3 |")).toEqual(["`", "next", "col3"]);
    expect(splitTableCells("| `` | next | col3 |")).toEqual(["``", "next", "col3"]);

    const loneBacktickTable = renderMd(
      "| A | B | C |\n|---|---|---|\n| ` | next | col3 |",
    );
    expect(loneBacktickTable).toContain("<td>`</td><td>next</td><td>col3</td>");

    const emptyPairTable = renderMd(
      "| A | B | C |\n|---|---|---|\n| `` | next | col3 |",
    );
    expect(emptyPairTable).toContain("<td>``</td><td>next</td><td>col3</td>");
  });

  it("scans thousands of unclosed $$ and \\[ lines in linear time with exact fallback output", () => {
    const unclosedDollarDoc = `${"$$ x\n".repeat(6_400)}tail`;
    const dollarStart = performance.now();
    const dollarParsed = parseMarkdown(unclosedDollarDoc);
    const dollarElapsedMs = performance.now() - dollarStart;

    expect(dollarParsed.hasMath).toBe(false);
    expect(dollarParsed.blocks).toHaveLength(6_401);
    expect(dollarParsed.blocks[0]).toEqual({
      kind: "paragraph",
      children: [{ kind: "text", value: "$$ x" }],
    });
    expect(dollarParsed.blocks[6_400]).toEqual({
      kind: "paragraph",
      children: [{ kind: "text", value: "tail" }],
    });
    expect(dollarElapsedMs).toBeLessThan(100);

    const unclosedBracketDoc = `${"\\[ x\n".repeat(6_400)}tail`;
    const bracketStart = performance.now();
    const bracketParsed = parseMarkdown(unclosedBracketDoc);
    const bracketElapsedMs = performance.now() - bracketStart;

    expect(bracketParsed.hasMath).toBe(false);
    expect(bracketParsed.blocks).toHaveLength(6_401);
    expect(bracketParsed.blocks[0]).toEqual({
      kind: "paragraph",
      children: [{ kind: "text", value: "\\[ x" }],
    });
    expect(bracketParsed.blocks[6_400]).toEqual({
      kind: "paragraph",
      children: [{ kind: "text", value: "tail" }],
    });
    expect(bracketElapsedMs).toBeLessThan(100);
  });

  it("does not suppress later display math blocks after a same-line $$...$$ miss", () => {
    const parsed = parseMarkdown("$$a$$ and $$b$$\n$$\nx^2 + 1\n$$");
    expect(parsed.hasMath).toBe(true);
    expect(parsed.blocks).toHaveLength(2);
    expect(parsed.blocks[0]?.kind).toBe("paragraph");
    expect(parsed.blocks[1]).toEqual({ kind: "math", tex: "x^2 + 1" });
  });

  it("splits pipe lines with repeated unclosed \\(, $$, and $ in linear time with exact fallback output", () => {
    const unclosedParenLine = `|${"\\(x ".repeat(4_000)}|`;
    const parenStart = performance.now();
    const parenCells = splitTableCells(unclosedParenLine);
    const parenElapsedMs = performance.now() - parenStart;

    expect(parenCells).toEqual(["\\(x ".repeat(4_000).trim()]);
    expect(parenElapsedMs).toBeLessThan(50);

    const unclosedParenDoc = `a | b\n${unclosedParenLine}`;
    const docStart = performance.now();
    const docParsed = parseMarkdown(unclosedParenDoc);
    const docElapsedMs = performance.now() - docStart;
    expect(docParsed.hasMath).toBe(false);
    expect(docParsed.blocks).toHaveLength(2);
    expect(docElapsedMs).toBeLessThan(50);

    const unclosedDoubleDollarLine = `|${"$$".repeat(1)}${"\\$$ ".repeat(4_000)}|`;
    const ddStart = performance.now();
    const ddCells = splitTableCells(unclosedDoubleDollarLine);
    const ddElapsedMs = performance.now() - ddStart;
    expect(ddCells).toEqual([`${"$$"}${"\\$$ ".repeat(4_000)}`.trim()]);
    expect(ddElapsedMs).toBeLessThan(50);

    const unclosedSingleDollarLine = `|$a ${"\\$ ".repeat(4_000)}|`;
    const sdStart = performance.now();
    const sdCells = splitTableCells(unclosedSingleDollarLine);
    const sdElapsedMs = performance.now() - sdStart;
    expect(sdCells).toEqual([`$a ${"\\$ ".repeat(4_000)}`.trim()]);
    expect(sdElapsedMs).toBeLessThan(50);
  });

  it("preserves single-dollar math after rejected currency and endedWithPipe across escaped pipes and backticks", () => {
    expect(splitTableCells("| $5 and $|x|$ | next |")).toEqual(["$5 and $|x|$", "next"]);
    expect(splitTableCells("| A \\|")).toEqual(["A |"]);
    expect(splitTableCells("| A | `x | y`")).toEqual(["A", "`x | y`"]);
    expect(splitTableCells("| A | `x | y` |")).toEqual(["A", "`x | y`"]);
    expect(splitTableCells("| \\|")).toEqual(["|"]);
  });
});
