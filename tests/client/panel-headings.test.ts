import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DocIntelPanel } from "../../src/client/components/workspace/DocIntelPanel.js";
import { GitSnapshotPanel } from "../../src/client/components/workspace/GitSnapshotPanel.js";
import type { GitSnapshotState } from "../../src/client/components/workspace/git-export.js";

const STYLES_CSS = readFileSync(resolve(process.cwd(), "src/client/styles.css"), "utf8");

describe("collapsible workspace panel headings (PanelHeader)", () => {
  it("renders DocIntelPanel titles as semantic h2 via PanelHeader across providers and error state", () => {
    const sarvamHtml = renderToStaticMarkup(
      createElement(DocIntelPanel, {
        provider: "sarvam",
        state: { kind: "idle" },
        onSubmitFile: async () => {},
        onInsertIntoChat: () => {},
        onReset: () => {},
        onDismiss: () => {},
      }),
    );
    expect(sarvamHtml).toContain(
      '<div class="panel-head ws-git-panel-head"><h2>Document AI (Sarvam)</h2><button type="button" class="btn btn-sm" aria-label="Close Document AI panel">Close</button></div>',
    );
    expect(sarvamHtml).not.toContain("<strong>Document AI");

    const azureHtml = renderToStaticMarkup(
      createElement(DocIntelPanel, {
        provider: "azure",
        state: { kind: "error", message: "Unsupported binary header." },
        onSubmitFile: async () => {},
        onInsertIntoChat: () => {},
        onReset: () => {},
        onDismiss: () => {},
      }),
    );
    expect(azureHtml).toContain('class="ws-git-panel ws-doc-panel is-error"');
    expect(azureHtml).toContain(
      '<div class="panel-head ws-git-panel-head"><h2>Document AI (Azure Foundry BYOK)</h2><button type="button" class="btn btn-sm" aria-label="Close Document AI panel">Close</button></div>',
    );
    expect(azureHtml).not.toContain("<strong>Document AI");
  });

  it("renders GitSnapshotPanel titles as semantic h2 via PanelHeader across all status states", () => {
    const cases: ReadonlyArray<{ readonly state: GitSnapshotState; readonly expectedTitle: string }> = [
      {
        state: {
          kind: "prepared",
          threadId: "thread_1",
          repoName: "prismoar-snap-1",
          branch: "main",
          contentSha256: "0123456789abcdef0123456789abcdef",
          expiresAt: Date.UTC(2026, 11, 29, 0, 0, 0),
          finalizedHeadSha: null,
        },
        expectedTitle: "Git Snapshot Prepared",
      },
      {
        state: {
          kind: "prepared",
          threadId: "thread_2",
          repoName: "prismoar-snap-2",
          branch: "main",
          contentSha256: "0123456789abcdef0123456789abcdef",
          expiresAt: Date.UTC(2026, 11, 29, 0, 0, 0),
          finalizedHeadSha: "abcdef1234567",
        },
        expectedTitle: "Git Snapshot Ready to Clone",
      },
      {
        state: {
          kind: "unchanged",
          threadId: "thread_3",
          contentSha256: "0123456789abcdef0123456789abcdef",
        },
        expectedTitle: "NO_CHANGES_TO_EXPORT",
      },
      {
        state: {
          kind: "error",
          threadId: "thread_4",
          responseCode: "EXPORT_RATE_LIMITED",
          message: "Rate limited.",
        },
        expectedTitle: "Git Snapshot Rate Limited (5-per-24h)",
      },
      {
        state: {
          kind: "error",
          threadId: "thread_5",
          responseCode: "INTERNAL_ERROR",
          message: "Upstream error.",
        },
        expectedTitle: "Git Snapshot Error",
      },
    ];

    for (const testCase of cases) {
      const html = renderToStaticMarkup(
        createElement(GitSnapshotPanel, {
          state: testCase.state,
          finalizing: false,
          finalizeError: null,
          onFinalizeHead: async () => true,
          onDismiss: () => {},
        }),
      );
      expect(html).toContain(
        `<div class="panel-head ws-git-panel-head"><h2>${testCase.expectedTitle}</h2><button type="button" class="btn btn-sm" aria-label="Dismiss Git snapshot panel">Dismiss</button></div>`,
      );
      expect(html).not.toContain(`<strong>${testCase.expectedTitle}</strong>`);
    }
  });

  it("defines compact PanelHeader CSS overrides and mobile wrapping for .ws-git-panel-head", () => {
    expect(STYLES_CSS).toMatch(
      /\.panel-head\.ws-git-panel-head\s*\{[^}]*background:\s*transparent;[^}]*padding:\s*0;[^}]*border-bottom:\s*0;/,
    );
    expect(STYLES_CSS).toMatch(
      /\.panel-head\.ws-git-panel-head h2\s*\{[^}]*white-space:\s*normal;/,
    );
  });
});
