import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it } from "vitest";
import { preloadSafeMath, SafeMarkdown } from "../../src/client/components/SafeMarkdown.js";
import { SafeMath } from "../../src/client/components/SafeMath.js";
import { MAX_MATH_CHARS } from "../../src/client/components/math-symbols.js";

function renderMath(tex: string, display = false): string {
  return renderToStaticMarkup(createElement(SafeMath, { tex, display }));
}

describe("SafeMarkdown LaTeX MathML rendering", () => {
  beforeAll(async () => {
    await preloadSafeMath();
  });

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
    const mathTag = html.match(/<math[^>]*>/)?.[0] ?? "";
    expect(mathTag).not.toContain("aria-label=");
    expect(html).toContain(
      '<div class="scrollable-region md-math-block" tabindex="0" role="region" aria-label="Mathematical equation">',
    );
    expect(html).toContain(
      '<annotation encoding="application/x-tex">\\text{&lt;img src=x onerror=alert(1)&gt;}</annotation>',
    );
  });

  it("omits aria-label on <math> and wraps native MathML in <semantics> with TeX <annotation>", () => {
    const inlineHtml = renderMath("\\frac{a + b}{\\sqrt{c}}", false);
    expect(inlineHtml).toContain('<math display="inline" class="md-math-inline">');
    expect(inlineHtml).not.toContain("aria-label=");
    expect(inlineHtml).not.toContain("scrollable-region");
    expect(inlineHtml).not.toContain('tabindex="0"');
    expect(inlineHtml).toContain("<semantics><mfrac>");
    expect(inlineHtml).toContain("<msqrt>");
    expect(inlineHtml).toContain(
      '<annotation encoding="application/x-tex">\\frac{a + b}{\\sqrt{c}}</annotation></semantics>',
    );

    const displayHtml = renderMath("\\begin{bmatrix} 1 & 0 \\\\ 0 & 1 \\end{bmatrix}", true);
    expect(displayHtml).toContain(
      '<div class="scrollable-region md-math-block" tabindex="0" role="region" aria-label="Mathematical equation">',
    );
    expect(displayHtml).toContain('<math display="block" class="md-math-display">');
    const displayMathTag = displayHtml.match(/<math[^>]*>/)?.[0] ?? "";
    expect(displayMathTag).not.toContain("aria-label=");
    expect(displayHtml).toContain("<semantics>");
    expect(displayHtml).toContain("<mtable>");
    expect(displayHtml).toContain(
      '<annotation encoding="application/x-tex">\\begin{bmatrix} 1 &amp; 0 \\\\ 0 &amp; 1 \\end{bmatrix}</annotation></semantics>',
    );

    const emptyHtml = renderMath("   ", false);
    expect(emptyHtml).not.toContain("aria-label=");
    expect(emptyHtml).toContain(
      '<semantics><mrow></mrow><annotation encoding="application/x-tex"></annotation></semantics>',
    );
  });

  it("consumes full unbraced \\command tokens in superscripts, fractions, and accents", () => {
    const expPi = renderMath("e^\\pi");
    expect(expPi).toContain("<msup><mi>e</mi><mi>π</mi></msup>");
    expect(expPi).not.toContain("<mo>\\</mo>");

    const sumInf = renderMath("\\sum_{i=1}^\\infty", true);
    expect(sumInf).toContain("<munderover>");
    expect(sumInf).toContain("<mi>∞</mi>");
    expect(sumInf).not.toContain("<mo>\\</mo>");

    const fracGreek = renderMath("\\frac\\alpha\\beta");
    expect(fracGreek).toContain("<mfrac><mi>α</mi><mi>β</mi></mfrac>");

    const hatTheta = renderMath("\\hat\\theta");
    expect(hatTheta).toContain('<mover><mi>θ</mi><mo accent="true">^</mo></mover>');
  });

  it("parses \\mathbf, \\boldsymbol, and \\mathit arguments as math sub-expressions with mathvariant", () => {
    const boldGreek = renderMath("\\boldsymbol{\\alpha}");
    expect(boldGreek).toContain('<mi mathvariant="bold">α</mi>');
    expect(boldGreek).not.toContain(">\\alpha<");

    const boldExpr = renderMath("\\mathbf{x + 2}");
    expect(boldExpr).toContain('<mi mathvariant="bold">x</mi>');
    expect(boldExpr).toContain('<mo mathvariant="bold">+</mo>');
    expect(boldExpr).toContain('<mn mathvariant="bold">2</mn>');

    const italicGreek = renderMath("\\mathit{\\Gamma}");
    expect(italicGreek).toContain('<mi mathvariant="italic">Γ</mi>');
    expect(italicGreek).not.toContain(">\\Gamma<");
  });

  it("renders escaped \\# in math mode without leaking a backslash", () => {
    const html = renderMath("a \\# b");
    expect(html).toContain("<mo>#</mo>");
    expect(html).not.toContain("<mi>\\#</mi>");
  });

  it("preserves escaped \\& inside environments without creating extra table cells", () => {
    const html = renderMath(
      "\\begin{cases} \\text{A\\&B} & y > 0 \\\\ \\text{C} & y \\le 0 \\end{cases}",
      true,
    );
    expect(html).toContain("<mtext>A&amp;B</mtext>");
    const mtdMatches = html.match(/<mtd>/g) ?? [];
    expect(mtdMatches).toHaveLength(4);
  });

  it("tracks nesting depth for nested same-named environments such as pmatrix", () => {
    const html = renderMath(
      "\\begin{pmatrix} \\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix} & 0 \\\\ 0 & 1 \\end{pmatrix}",
      true,
    );
    const tableMatches = html.match(/<mtable>/g) ?? [];
    expect(tableMatches).toHaveLength(2);
    const presentationMl = html.split("<annotation")[0] ?? "";
    expect(presentationMl).not.toContain("\\end");
    expect(presentationMl).toContain("<mn>4</mn>");
  });

  it("supports mroot, accents, \\mathbb, and enforces depth and length caps safely", () => {
    const rootHtml = renderMath("\\sqrt[3]{8}");
    expect(rootHtml).toContain("<mroot><mn>8</mn><mn>3</mn></mroot>");

    const accentHtml = renderMath("\\vec{v} + \\underline{x}");
    expect(accentHtml).toContain('<mover><mi>v</mi><mo accent="true">→</mo></mover>');
    expect(accentHtml).toContain('<munder><mi>x</mi><mo accent="true">_</mo></munder>');

    const bbHtml = renderMath("\\mathbb{R} \\cup \\mathbb{Z}");
    expect(bbHtml).toContain("<mi>ℝ</mi>");
    expect(bbHtml).toContain("<mi>ℤ</mi>");

    const deeplyNested = "{".repeat(40) + "x" + "}".repeat(40);
    const deepHtml = renderMath(deeplyNested);
    expect(deepHtml).toContain("<math");
    expect(deepHtml).toContain("<mtext>");

    const longInput = "x+".repeat(MAX_MATH_CHARS);
    const longHtml = renderMath(longInput);
    expect(longHtml).toContain("<math");
    expect(longHtml).not.toContain("style=");
  });

  it("ignores Object.prototype keys across environments, \\mathbb, \\left, standalone commands, spacing, accents, and big operators", () => {
    const protoKeys = [
      "toString",
      "constructor",
      "__proto__",
      "valueOf",
      "hasOwnProperty",
    ] as const;

    for (const key of protoKeys) {
      const envHtml = renderMath(`\\begin{${key}} 1 & 2 \\end{${key}}`, true);
      const envMl = envHtml.split("<annotation")[0] ?? "";
      expect(envMl).toContain("<semantics><mtable><mtr><mtd><mn>1</mn></mtd><mtd><mn>2</mn></mtd></mtr></mtable>");
      expect(envMl).not.toContain("<mo>");
      expect(envMl).not.toContain("function");

      const bbHtml = renderMath(`\\mathbb{${key}}`);
      const bbMl = bbHtml.split("<annotation")[0] ?? "";
      expect(bbMl).toContain(`<mi>${key}</mi>`);
      expect(bbMl).not.toContain("function");

      const leftHtml = renderMath(`\\left\\${key} x \\right.`);
      const leftMl = leftHtml.split("<annotation")[0] ?? "";
      expect(leftMl).not.toContain("function");
      if (/^[A-Za-z]+$/.test(key)) {
        expect(leftMl).toContain(`<mo>${key}</mo>`);
      }

      const cmdHtml = renderMath(`\\${key}`);
      const cmdMl = cmdHtml.split("<annotation")[0] ?? "";
      expect(cmdMl).not.toContain("<mspace");
      expect(cmdMl).not.toContain("function");
      if (/^[A-Za-z]+$/.test(key)) {
        expect(cmdMl).toContain(`<mi>\\${key}</mi>`);
      }

      const accentHtml = renderMath(`\\${key}{x}`);
      const accentMl = accentHtml.split("<annotation")[0] ?? "";
      expect(accentMl).not.toContain("<mover>");
      expect(accentMl).not.toContain("<munder>");
      expect(accentMl).not.toContain("<mspace");
      expect(accentMl).not.toContain("function");

      const bigOpHtml = renderMath(`\\${key}_{i=1}^{n}`, true);
      const bigOpMl = bigOpHtml.split("<annotation")[0] ?? "";
      expect(bigOpMl).not.toContain("<munderover>");
      expect(bigOpMl).not.toContain('largeop="true"');
      expect(bigOpMl).not.toContain("<mspace");
      expect(bigOpMl).not.toContain("function");
    }

    const validSpacingHtml = renderMath("a \\quad b");
    expect(validSpacingHtml).toContain('<mspace width="1em"></mspace>');

    const validDelimHtml = renderMath("\\left\\lfloor x \\right\\rfloor");
    expect(validDelimHtml).toContain("<mo>⌊</mo>");
    expect(validDelimHtml).toContain("<mo>⌋</mo>");
  });
});
