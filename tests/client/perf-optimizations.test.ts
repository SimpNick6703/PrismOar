import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { isStaticLegalRoute } from "../../src/client/App.js";
import { CircuitMiniGame } from "../../src/client/components/CircuitMiniGame.js";
import { CircuitMiniGamePanel } from "../../src/client/components/CircuitMiniGamePanel.js";
import { SafeMarkdown } from "../../src/client/components/SafeMarkdown.js";
import { computeDiffWindow, SplitDiffDemo } from "../../src/client/components/SplitDiffDemo.js";

describe("client performance optimizations", () => {
  it("identifies static legal routes that skip Worker API and starter fetches", () => {
    expect(isStaticLegalRoute("privacy")).toBe(true);
    expect(isStaticLegalRoute("terms")).toBe(true);
    expect(isStaticLegalRoute("overview")).toBe(false);
    expect(isStaticLegalRoute("workspace")).toBe(false);
    expect(isStaticLegalRoute("diff")).toBe(false);
    expect(isStaticLegalRoute("settings")).toBe(false);
    expect(isStaticLegalRoute("admin")).toBe(false);
  });

  it("renders collapsed Board Duel dock button without mounting the board", () => {
    const html = renderToStaticMarkup(createElement(CircuitMiniGame));
    expect(html).toContain("Board Duel");
    expect(html).not.toContain("minigame-grid");
  });

  it("renders lazy CircuitMiniGamePanel only when open", () => {
    const closedHtml = renderToStaticMarkup(
      createElement(CircuitMiniGamePanel, { open: false, onHide: () => {} }),
    );
    expect(closedHtml).toBe("");

    const openHtml = renderToStaticMarkup(
      createElement(CircuitMiniGamePanel, { open: true, onHide: () => {} }),
    );
    expect(openHtml).toContain("minigame-grid");
    expect(openHtml).toContain("New Game");
    expect(openHtml).toContain("Hide");
  });

  it("memoizes SafeMarkdown with React.memo and renders formatted markdown", () => {
    const memoMarker = (SafeMarkdown as unknown as { readonly $$typeof?: symbol }).$$typeof;
    expect(memoMarker).toBe(Symbol.for("react.memo"));

    const html = renderToStaticMarkup(
      createElement(SafeMarkdown, {
        text: "## Heading\n\n- **Bold** and `inline`\n",
      }),
    );
    expect(html).toContain("<h3");
    expect(html).toContain("<strong>Bold</strong>");
    expect(html).toContain("md-code");
  });

  it("windows large diff tables and clamps bounds cleanly", () => {
    const small = computeDiffWindow(25, 0);
    expect(small.virtualized).toBe(false);
    expect(small.startIndex).toBe(0);
    expect(small.endIndex).toBe(25);
    expect(small.topSpacerPx).toBe(0);
    expect(small.bottomSpacerPx).toBe(0);

    const largeTop = computeDiffWindow(2000, 0);
    expect(largeTop.virtualized).toBe(true);
    expect(largeTop.startIndex).toBe(0);
    expect(largeTop.endIndex).toBeLessThan(100);
    expect(largeTop.topSpacerPx).toBe(0);
    expect(largeTop.bottomSpacerPx).toBeGreaterThan(0);

    const largeMid = computeDiffWindow(2000, 12000);
    expect(largeMid.startIndex).toBeGreaterThan(0);
    expect(largeMid.endIndex).toBeGreaterThan(largeMid.startIndex);
    expect(largeMid.topSpacerPx).toBeGreaterThan(0);
    expect(largeMid.bottomSpacerPx).toBeGreaterThan(0);

    // Clamps cleanly when scrollTop exceeds total height after row count shrinks.
    const clamped = computeDiffWindow(120, 50_000);
    expect(clamped.endIndex).toBe(120);
    expect(clamped.startIndex).toBeGreaterThanOrEqual(0);
    expect(clamped.bottomSpacerPx).toBe(0);
  });

  it("renders SplitDiffDemo inside a scrollable diff container", () => {
    const html = renderToStaticMarkup(createElement(SplitDiffDemo));
    expect(html).toContain("diff-table-scroll");
    expect(html).toContain("diff-table");
    expect(html).toContain("Prompt Split Diff Viewer");
  });
});
