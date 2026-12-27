import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SafeMarkdown } from "../../src/client/components/SafeMarkdown.js";
import { SafeMath } from "../../src/client/components/SafeMath.js";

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
    expect(html).not.toContain("aria-label=");
    expect(html).toContain(
      '<annotation encoding="application/x-tex">\\text{&lt;img src=x onerror=alert(1)&gt;}</annotation>',
    );
  });

  it("omits aria-label on <math> and wraps native MathML in <semantics> with TeX <annotation>", () => {
    const inlineHtml = renderToStaticMarkup(
      createElement(SafeMath, { tex: "\\frac{a + b}{\\sqrt{c}}", display: false }),
    );
    expect(inlineHtml).toContain('<math display="inline" class="md-math-inline">');
    expect(inlineHtml).not.toContain("aria-label=");
    expect(inlineHtml).toContain("<semantics><mfrac>");
    expect(inlineHtml).toContain("<msqrt>");
    expect(inlineHtml).toContain(
      '<annotation encoding="application/x-tex">\\frac{a + b}{\\sqrt{c}}</annotation></semantics>',
    );

    const displayHtml = renderToStaticMarkup(
      createElement(SafeMath, {
        tex: "\\begin{bmatrix} 1 & 0 \\\\ 0 & 1 \\end{bmatrix}",
        display: true,
      }),
    );
    expect(displayHtml).toContain('<math display="block" class="md-math-display">');
    expect(displayHtml).not.toContain("aria-label=");
    expect(displayHtml).toContain("<semantics>");
    expect(displayHtml).toContain("<mtable>");
    expect(displayHtml).toContain(
      '<annotation encoding="application/x-tex">\\begin{bmatrix} 1 &amp; 0 \\\\ 0 &amp; 1 \\end{bmatrix}</annotation></semantics>',
    );

    const emptyHtml = renderToStaticMarkup(createElement(SafeMath, { tex: "   ", display: false }));
    expect(emptyHtml).not.toContain("aria-label=");
    expect(emptyHtml).toContain(
      '<semantics><mrow></mrow><annotation encoding="application/x-tex"></annotation></semantics>',
    );
  });
});
