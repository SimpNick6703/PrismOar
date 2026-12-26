import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SafeMarkdown } from "../../src/client/components/SafeMarkdown.js";

describe("SafeMarkdown LaTeX MathML rendering", () => {
  it("renders inline and display LaTeX as native MathML with zero inline styles", () => {
    const md = [
      "Compute $E = mc^2$ and \\(\\frac{a + b}{\\sqrt{c}}\\).",
      "",
      "$$",
      "\\text{DMG} = \\sum_{i=1}^{n} \\alpha_i \\times \\left(1 + \\frac{\\beta}{100}\\right)",
      "$$",
      "",
      "\\[",
      "x = \\begin{cases} 1 & y > 0 \\\\ 0 & y \\le 0 \\end{cases}",
      "\\]",
    ].join("\n");
    const html = renderToStaticMarkup(createElement(SafeMarkdown, { text: md }));

    expect(html).toContain("<math");
    expect(html).toContain("<mfrac>");
    expect(html).toContain("<msqrt>");
    expect(html).toContain("<munderover>");
    expect(html).toContain("<mtable>");
    expect(html).toContain("α");
    expect(html).toContain("β");
    expect(html).toContain("×");
    expect(html).toContain("≤");
    expect(html).toContain("∑");
    expect(html).toContain("md-math-block");
    expect(html).not.toContain("style=");
    expect(html).not.toContain("<script");
  });

  it("does not misinterpret currency values or inline code spans as math", () => {
    const md = "Budget is $5 and $10, escaped \\$100, and shell var `$HOME`.";
    const html = renderToStaticMarkup(createElement(SafeMarkdown, { text: md }));

    expect(html).not.toContain("<math");
    expect(html).toContain("$5 and $10");
    expect(html).toContain("<code class=\"md-code\">$HOME</code>");
  });

  it("unescapes LaTeX punctuation inside \\text and \\mathrm without literal backslashes", () => {
    const html = renderToStaticMarkup(
      createElement(SafeMarkdown, {
        text: "$$\\text{Damage\\%} = 1 + \\mathrm{Special\\_Bonus} + \\text{A\\&B}$$",
      }),
    );
    expect(html).toContain("<mtext>Damage%</mtext>");
    expect(html).toContain('<mi mathvariant="normal">Special_Bonus</mi>');
    expect(html).toContain("<mtext>A&amp;B</mtext>");
  });

  it("safely escapes HTML payloads inside math text", () => {
    const html = renderToStaticMarkup(
      createElement(SafeMarkdown, { text: "$$\\text{<img src=x onerror=alert(1)>}$$" }),
    );
    expect(html).toContain("<math");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });
});
