import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { isStaticLegalRoute } from "../../src/client/App.js";
import { PromptsTab } from "../../src/client/components/admin/PromptsTab.js";
import { CircuitMiniGame } from "../../src/client/components/CircuitMiniGame.js";
import { CircuitMiniGamePanel } from "../../src/client/components/CircuitMiniGamePanel.js";
import { SafeMarkdown } from "../../src/client/components/SafeMarkdown.js";
import { computeDiffWindow, SplitDiffDemo } from "../../src/client/components/SplitDiffDemo.js";
import * as lineDiff from "../../src/shared/line-diff.js";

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

  it("skips computeSplitDiff in PromptsTab when draftMd equals latestContent and renders preview when changed", () => {
    const diffSpy = vi.spyOn(lineDiff, "computeSplitDiff");
    const versions = [
      {
        id: "v1",
        version_number: 1,
        content_md: "Line one\nLine two",
        status: "published",
        created_at: 1_700_000_000_000,
      },
    ];
    const baseProps = {
      prompts: [{ slug: "tutor_system", title: "Tutor System", active_version_id: "v1" }],
      selectedSlug: "tutor_system",
      versions,
      changeSummary: "",
      onSelectPrompt: () => {},
      onDraftChange: () => {},
      onChangeSummaryChange: () => {},
      onPublish: () => {},
    };

    const unchangedHtml = renderToStaticMarkup(
      createElement(PromptsTab, { ...baseProps, draftMd: "Line one\nLine two" }),
    );
    expect(diffSpy).not.toHaveBeenCalled();
    expect(unchangedHtml).not.toContain("file-preview");

    const changedHtml = renderToStaticMarkup(
      createElement(PromptsTab, { ...baseProps, draftMd: "Line one\nLine two updated\nLine three" }),
    );
    expect(diffSpy).toHaveBeenCalledTimes(1);
    expect(changedHtml).toContain("file-preview");
    expect(changedHtml).toContain("~ Line two -&gt; Line two updated");
    expect(changedHtml).toContain("+ Line three");
  });

  it("reuses memoized PromptsTab diff preview across changeSummary updates without calling computeSplitDiff again", async () => {
    const memoSlots: Array<{ value: unknown; deps: readonly unknown[] }> = [];
    let hookIndex = 0;

    vi.resetModules();
    vi.doMock("react", async () => {
      const actual = await vi.importActual<typeof import("react")>("react");
      return {
        ...actual,
        useDeferredValue: <T,>(value: T): T => value,
        useMemo: <T,>(factory: () => T, deps: readonly unknown[]): T => {
          const idx = hookIndex;
          hookIndex += 1;
          const prev = memoSlots[idx];
          if (
            prev !== undefined &&
            prev.deps.length === deps.length &&
            prev.deps.every((dep, i) => Object.is(dep, deps[i]))
          ) {
            return prev.value as T;
          }
          const nextValue = factory();
          memoSlots[idx] = { value: nextValue, deps: [...deps] };
          return nextValue;
        },
      };
    });

    try {
      const freshLineDiff = await import("../../src/shared/line-diff.js");
      const diffSpy = vi.spyOn(freshLineDiff, "computeSplitDiff");
      const { PromptsTab: FreshPromptsTab } = await import(
        "../../src/client/components/admin/PromptsTab.js"
      );

      const versions = [
        {
          id: "v1",
          version_number: 1,
          content_md: "Alpha\nBeta",
          status: "published",
          created_at: 1_700_000_000_000,
        },
      ];
      const baseProps = {
        prompts: [{ slug: "tutor_system", title: "Tutor System", active_version_id: "v1" }],
        selectedSlug: "tutor_system",
        versions,
        draftMd: "Alpha\nBeta edited",
        onSelectPrompt: () => {},
        onDraftChange: () => {},
        onChangeSummaryChange: () => {},
        onPublish: () => {},
      };

      hookIndex = 0;
      FreshPromptsTab({ ...baseProps, changeSummary: "" });
      expect(diffSpy).toHaveBeenCalledTimes(1);

      for (let i = 1; i <= 30; i += 1) {
        hookIndex = 0;
        FreshPromptsTab({ ...baseProps, changeSummary: `Update summary ${i}` });
      }
      expect(diffSpy).toHaveBeenCalledTimes(1);

      hookIndex = 0;
      FreshPromptsTab({ ...baseProps, draftMd: "Alpha\nBeta edited again", changeSummary: "Final" });
      expect(diffSpy).toHaveBeenCalledTimes(2);
    } finally {
      vi.doUnmock("react");
      vi.resetModules();
    }
  });
});
