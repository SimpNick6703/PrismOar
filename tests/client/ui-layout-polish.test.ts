import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { App } from "../../src/client/App.js";
import { AppHeader } from "../../src/client/app/AppHeader.js";
import { AdminConsole } from "../../src/client/components/AdminConsole.js";
import { BlueprintLanding } from "../../src/client/components/BlueprintLanding.js";
import { SettingsView } from "../../src/client/components/SettingsView.js";
import { ChatPane } from "../../src/client/components/workspace/ChatPane.js";
import { LearningMapSvgContent } from "../../src/client/components/workspace/LearningMapSvgContent.js";
import {
  computeMapLayout,
  MAP_NODE_WIDTH,
  parseTurnResponse,
  wrapNodeLabel,
} from "../../src/client/components/workspace/parsers.js";
import { ThreadSidebar } from "../../src/client/components/workspace/ThreadSidebar.js";
import { WorkspaceToolbar } from "../../src/client/components/workspace/WorkspaceToolbar.js";
import { WorkspaceView } from "../../src/client/components/WorkspaceView.js";
import { buildStarterLearningMap } from "../../src/shared/learning-map.js";

describe("learning map wrapping and edge-label collision prevention", () => {
  it("wraps long starter node titles across lines without truncation", () => {
    expect(wrapNodeLabel("Elevated 502 Spike")).toEqual({
      lines: ["Elevated 502 Spike"],
      truncated: false,
    });
    expect(wrapNodeLabel("Upstream DNS TTL Drift")).toEqual({
      lines: ["Upstream DNS TTL Drift"],
      truncated: false,
    });
    expect(wrapNodeLabel("Connection Pool Exhaustion")).toEqual({
      lines: ["Connection Pool Exhaustion"],
      truncated: false,
    });
    expect(wrapNodeLabel("Rotate Opaque __Host- Session")).toEqual({
      lines: ["Rotate Opaque __Host-", "Session"],
      truncated: false,
    });

    const veryLong = wrapNodeLabel(
      "This is an extraordinarily long learning map checkpoint title exceeding four lines and well over one hundred characters total",
    );
    expect(veryLong.lines).toHaveLength(4);
    expect(veryLong.truncated).toBe(true);
    expect(veryLong.lines[3]?.endsWith("...")).toBe(true);
  });

  it("spaces LR nodes wide enough for edge labels and renders pill backgrounds", () => {
    const map = buildStarterLearningMap({
      nodes: [
        { id: "symptom", label: "Elevated 502 Spike", kind: "symptom" },
        { id: "dns", label: "Upstream DNS TTL Drift", kind: "hypothesis" },
        { id: "pool", label: "Connection Pool Exhaustion", kind: "hypothesis" },
        { id: "resolved", label: "Verified Mitigation", kind: "terminal" },
      ],
      edges: [
        { src: "symptom", dst: "dns", label: "inspect resolver errors", probability: 0.55 },
        { src: "symptom", dst: "pool", label: "check active sockets", probability: 0.45 },
        { src: "dns", dst: "resolved", label: "pin healthy resolver", probability: 0.8 },
        { src: "pool", dst: "resolved", label: "cap keep-alive timeout", probability: 0.7 },
      ],
    });

    const lrLayout = computeMapLayout(map, "LR");
    const symptom = lrLayout.nodeCoords.get("symptom");
    const dns = lrLayout.nodeCoords.get("dns");
    expect(symptom).toBeDefined();
    expect(dns).toBeDefined();
    const clearGap = (dns?.x ?? 0) - (symptom?.x ?? 0) - MAP_NODE_WIDTH;
    expect(clearGap).toBeGreaterThanOrEqual(160);

    const svgHtml = renderToStaticMarkup(
      createElement(
        "svg",
        null,
        createElement(LearningMapSvgContent, {
          learningMap: map,
          nodeCoords: lrLayout.nodeCoords,
          orientation: "LR",
          selectedNodeId: "symptom",
          onSelectNode: () => {},
        }),
      ),
    );
    expect(svgHtml).toContain('class="ws-edge-label-pill"');
    expect(svgHtml).toContain("Upstream DNS TTL");
    expect(svgHtml).toContain("Drift");
    expect(svgHtml).toContain("Connection Pool");
    expect(svgHtml).toContain("Exhaustion");
    expect(svgHtml).not.toContain("style=");
  });

  it("routes TD detour edges horizontally between right/left ports and separates stacked detour pills", () => {
    const map = {
      nodes: [
        { id: "cp", label: "Why it matters", kind: "checkpoint" as const, status: "covered" as const, depth: 2, lane: 0 },
        { id: "d1", label: "Offtopic question one", kind: "detour" as const, status: "active" as const, depth: 2, lane: 2.5 },
        { id: "d2", label: "Offtopic question two", kind: "detour" as const, status: "active" as const, depth: 3, lane: 2.5 },
      ],
      edges: [
        { id: "e1", src: "cp", dst: "d1", style: "dotted" as const, label: "detour" },
        { id: "e2", src: "cp", dst: "d2", style: "dotted" as const, label: "detour" },
      ],
    };
    const td = computeMapLayout(map, "TD");
    const cpPos = td.nodeCoords.get("cp")!;
    const d1Pos = td.nodeCoords.get("d1")!;
    const d2Pos = td.nodeCoords.get("d2")!;

    const html = renderToStaticMarkup(
      createElement(
        "svg",
        null,
        createElement(LearningMapSvgContent, {
          learningMap: map,
          nodeCoords: td.nodeCoords,
          orientation: "TD",
          selectedNodeId: "cp",
          onSelectNode: () => {},
        }),
      ),
    );

    // Exits right side of cp (x + 110) and enters left side of d1 (x - 110) at matching y.
    expect(html).toContain(`M ${cpPos.x + 110} ${cpPos.y} C`);
    expect(html).toContain(`${d1Pos.x - 110} ${d1Pos.y}`);
    expect(html).toContain(`${d2Pos.x - 110} ${d2Pos.y}`);

    const pillYs = [...html.matchAll(/class="ws-edge-label-pill" x="[^"]+" y="([^"]+)"/g)].map((m) =>
      Number(m[1]),
    );
    expect(pillYs).toHaveLength(2);
    expect(Math.abs((pillYs[1] ?? 0) - (pillYs[0] ?? 0))).toBeGreaterThanOrEqual(60);
    expect(html).not.toContain("style=");
  });
});

describe("header, footer, settings, overview, and toolbar polish", () => {
  it("moves Privacy, Terms, health badge, and Board Duel into the footer and warns only on health errors", () => {
    const healthyHeaderHtml = renderToStaticMarkup(
      createElement(AppHeader, {
        route: "overview",
        theme: "dark",
        health: { status: "ok", requestId: "req-12345678", checkedAt: "10:00" },
        me: null,
        providers: [],
        authMenuOpen: false,
        onNavClick: () => {},
        onCheckHealth: () => {},
        onToggleTheme: () => {},
        onAuthMenuOpenChange: () => {},
        onToggleViewAs: () => {},
        onLogout: () => {},
      }),
    );
    expect(healthyHeaderHtml).not.toContain(">Privacy<");
    expect(healthyHeaderHtml).not.toContain(">Terms<");
    expect(healthyHeaderHtml).not.toContain(">Diff Viewer<");
    expect(healthyHeaderHtml).not.toContain("api: ok");
    expect(healthyHeaderHtml).not.toContain("health-error-banner");

    const adminHtml = renderToStaticMarkup(createElement(AdminConsole));
    expect(adminHtml).toContain("Split Diff Viewer");
    expect(adminHtml).toContain('href="/diff"');

    const errorHeaderHtml = renderToStaticMarkup(
      createElement(AppHeader, {
        route: "overview",
        theme: "dark",
        health: { status: "error", requestId: "req-deadbeef", checkedAt: "10:00" },
        me: null,
        providers: [],
        authMenuOpen: false,
        onNavClick: () => {},
        onCheckHealth: () => {},
        onToggleTheme: () => {},
        onAuthMenuOpenChange: () => {},
        onToggleViewAs: () => {},
        onLogout: () => {},
      }),
    );
    expect(errorHeaderHtml).toContain("health-error-banner");
    expect(errorHeaderHtml).toContain('role="alert"');
    expect(errorHeaderHtml).toContain("Retry");

    const appHtml = renderToStaticMarkup(createElement(App));
    const footerStart = appHtml.indexOf('<footer class="footer"');
    expect(footerStart).toBeGreaterThan(-1);
    const footerHtml = appHtml.slice(footerStart);
    expect(footerHtml).toContain(">Privacy<");
    expect(footerHtml).toContain(">Terms<");
    expect(footerHtml).toContain("health-pill");
    expect(footerHtml).not.toContain(">Board Duel<");
    expect(appHtml).toContain('<section class="overview-duel-rail" aria-label="Optional mini-game">');
    expect(appHtml).not.toContain("<aside");
    expect(appHtml).toContain(">Board Duel<");
    expect(appHtml).not.toContain("minigame-dock");
    expect(appHtml).not.toContain("style=");
  });

  it("moves pane collapse buttons into ThreadSidebar/ChatPane headers, adds height cycling, and hides Starter Notes when signed in", () => {
    const sidebarHtml = renderToStaticMarkup(
      createElement(ThreadSidebar, {
        signedIn: true,
        threads: [],
        activeThreadId: null,
        starters: [],
        activeTopicTitle: "Tokens",
        searchNote: null,
        exportStatus: null,
        renaming: false,
        renameError: null,
        onNewThread: async () => {},
        onOpenThread: async () => {},
        onRenameThread: async () => true,
        onSwitchStarter: () => {},
        onSearchTranscript: async () => {},
        onCollapse: () => {},
      }),
    );
    expect(sidebarHtml).toContain('aria-label="Hide threads sidebar"');

    const chatHtml = renderToStaticMarkup(
      createElement(ChatPane, {
        lastRequestId: null,
        activeTopicTitle: "Tokens",
        signedIn: true,
        messages: [],
        sending: false,
        prefillRequest: null,
        onSubmitMessage: async () => true,
        onCollapse: () => {},
      }),
    );
    expect(chatHtml).toContain("ws-chat-height-md");
    expect(chatHtml).toContain('aria-label="Medium, cycle conversation height"');
    expect(chatHtml).toContain('aria-label="Hide conversation pane"');

    const parsedTurn = parseTurnResponse({
      title: "Tokens",
      assistantMessage: { id: "a1", contentText: "Off topic reply", createdAt: 1_700_000_000_000 },
      decision: { model: "sarvam-prism", route: "detour", confidence: 0.88, offTopicProb: 0.91 },
    });
    expect(parsedTurn?.decision).toEqual({
      model: "sarvam-prism",
      route: "detour",
      confidence: 0.88,
      offTopicProb: 0.91,
    });

    const prismChatHtml = renderToStaticMarkup(
      createElement(ChatPane, {
        lastRequestId: null,
        activeTopicTitle: "Tokens",
        signedIn: true,
        messages: [
          {
            id: "a1",
            role: "assistant",
            text: "Noted detour.",
            createdAtMs: 1_700_000_000_000,
            prismDecision: {
              model: "sarvam-prism",
              route: "detour",
              confidence: 0.88,
              offTopicProb: 0.91,
            },
          },
        ],
        sending: false,
        prefillRequest: null,
        onSubmitMessage: async () => true,
      }),
    );
    expect(prismChatHtml).toContain("Prism: detour 88%");
    expect(prismChatHtml).toContain("is-detour");
    expect(prismChatHtml).not.toContain("style=");

    const signedInWorkspace = renderToStaticMarkup(
      createElement(WorkspaceView, {
        starters: [
          {
            id: "s1",
            title: "Outage Lab",
            mode: "diagnose",
            graph: { nodes: [{ id: "n1", label: "Start", kind: "start" }], edges: [] },
            files: [{ path: "nodes/n1.md", content: "# Note" }],
          },
        ],
        activeBundle: {
          id: "s1",
          title: "Outage Lab",
          mode: "diagnose",
          graph: { nodes: [{ id: "n1", label: "Start", kind: "start" }], edges: [] },
          files: [{ path: "nodes/n1.md", content: "# Note" }],
        },
        onSelectBundle: () => {},
        signedIn: true,
      }),
    );
    expect(signedInWorkspace).not.toContain("Starter Notes &amp; Files");
    expect(signedInWorkspace).not.toContain("Hide Threads");
    expect(signedInWorkspace).not.toContain("Hide Chat");
    expect(signedInWorkspace).not.toContain("<aside");
    expect(signedInWorkspace).not.toContain("style=");
  });

  it("groups Export JSON, Import JSON, and Git Snapshot inside Export / Sync menu with disabled hint", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspaceToolbar, {
        leftCollapsed: false,
        onToggleLeft: () => {},
        orientation: "LR",
        onSelectOrientation: () => {},
        chatCollapsed: false,
        onToggleChat: () => {},
        signedIn: true,
        activeThreadId: null,
        models: [],
        selectedModel: "sarvam-105b",
        onSelectModel: () => {},
        credits: null,
        importing: false,
        preparingGitSnapshot: false,
        onImportJsonFile: async () => {},
        onPrepareGitSnapshot: async () => {},
        onExportJson: () => {},
        workspaceError: null,
        onDismissError: () => {},
      }),
    );
    expect(html).toContain("Export / Sync");
    expect(html).toContain("Export JSON");
    expect(html).toContain("Import JSON");
    expect(html).toContain("Git Snapshot");
    expect(html).toContain("Select or start a saved thread to create a Git snapshot.");
    expect(html).toContain("Doc AI");
    expect(html).not.toContain("style=");
  });

  it("spans Connected Accounts across the settings grid and keeps Overview placeholder concise", () => {
    const settingsHtml = renderToStaticMarkup(
      createElement(SettingsView, { userAuditLogEnabled: false }),
    );
    expect(settingsHtml).toContain("settings-card-wide");
    expect(settingsHtml).not.toContain("style=");

    const landingHtml = renderToStaticMarkup(
      createElement(BlueprintLanding, {
        signedIn: false,
        recentPaths: [],
        onStartCustomPath: () => {},
        onOpenRecentPath: () => {},
        onOpenStarter: () => {},
        onSignInClick: () => {},
      }),
    );
    expect(landingHtml).toContain('placeholder="What do you want to learn?"');
    expect(landingHtml).not.toContain("style=");
  });
});

function extractCssRuleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  if (match === null || match[1] === undefined) {
    throw new Error(`Missing CSS rule for selector: ${selector}`);
  }
  return match[1];
}

function parseZIndex(ruleBody: string): number {
  const match = ruleBody.match(/z-index\s*:\s*(\d+)/);
  if (match === null || match[1] === undefined) {
    throw new Error(`Missing z-index declaration in rule: ${ruleBody}`);
  }
  return Number(match[1]);
}

describe("mobile CSS stacking order, Export menu anchoring, and 24px target floors", () => {
  const stylesCss = readFileSync(resolve(process.cwd(), "src/client/styles.css"), "utf8");
  const mobileBlockStart = stylesCss.indexOf("@media (max-width: 640px)");
  const mobileBlock = mobileBlockStart >= 0 ? stylesCss.slice(mobileBlockStart) : "";

  it("keeps mobile .health-error-banner in normal flow while layering .view-as-ribbon > .topbar > lower overlays and preserving scroll-padding-top", () => {
    expect(mobileBlockStart).toBeGreaterThan(-1);

    const htmlRule = extractCssRuleBody(stylesCss, "html");
    expect(htmlRule).toMatch(/scroll-padding-top\s*:\s*120px/);

    const viewAsRule = extractCssRuleBody(mobileBlock, ".view-as-ribbon");
    const topbarRule = extractCssRuleBody(mobileBlock, ".topbar");
    const healthBannerRule = extractCssRuleBody(mobileBlock, ".health-error-banner");

    expect(viewAsRule).toMatch(/position\s*:\s*sticky/);
    expect(viewAsRule).toMatch(/top\s*:\s*0/);
    expect(healthBannerRule).toMatch(/position\s*:\s*static/);
    expect(healthBannerRule).toMatch(/top\s*:\s*auto/);
    expect(healthBannerRule).toMatch(/z-index\s*:\s*auto/);
    expect(healthBannerRule).not.toMatch(/position\s*:\s*sticky/);
    expect(healthBannerRule).not.toMatch(/top\s*:\s*0/);
    expect(topbarRule).toMatch(/position\s*:\s*relative/);

    const viewAsZ = parseZIndex(viewAsRule);
    const topbarZ = parseZIndex(topbarRule);
    const exportMenuZ = parseZIndex(extractCssRuleBody(stylesCss, ".ws-export-menu-panel"));
    const duelRailZ = parseZIndex(extractCssRuleBody(stylesCss, ".overview-duel-rail"));
    const footerZ = parseZIndex(extractCssRuleBody(stylesCss, ".footer"));

    expect(topbarZ).toBe(40);
    expect(viewAsZ).toBeGreaterThan(topbarZ);
    expect(topbarZ).toBeGreaterThan(exportMenuZ);
    expect(exportMenuZ).toBeGreaterThan(duelRailZ);
    expect(duelRailZ).toBeGreaterThan(footerZ);
  });

  it("anchors mobile .ws-export-menu-panel full-width to .ws-toolbar without left-edge clipping", () => {
    const toolbarRule = extractCssRuleBody(mobileBlock, ".ws-toolbar");
    const exportMenuRule = extractCssRuleBody(mobileBlock, ".ws-export-menu");
    const exportPanelRule = extractCssRuleBody(mobileBlock, ".ws-export-menu-panel");

    expect(toolbarRule).toMatch(/position\s*:\s*relative/);
    expect(exportMenuRule).toMatch(/position\s*:\s*static/);
    expect(exportPanelRule).toMatch(/left\s*:\s*0/);
    expect(exportPanelRule).toMatch(/right\s*:\s*0/);
    expect(exportPanelRule).toMatch(/min-width\s*:\s*0/);
    expect(exportPanelRule).toMatch(/max-width\s*:\s*none/);
  });

  it("enforces --target-min (24px desktop, 28px mobile) across footer links, workspace header controls, and settings inputs", () => {
    const rootRule = extractCssRuleBody(stylesCss, ":root");
    expect(rootRule).toMatch(/--target-min\s*:\s*24px/);

    const mobileRootRule = extractCssRuleBody(mobileBlock, ":root");
    expect(mobileRootRule).toMatch(/--target-min\s*:\s*28px/);

    const footerLinkRule = extractCssRuleBody(stylesCss, ".footer-links a");
    expect(footerLinkRule).toMatch(/display\s*:\s*inline-flex/);
    expect(footerLinkRule).toMatch(/align-items\s*:\s*center/);
    expect(footerLinkRule).toMatch(/min-height\s*:\s*var\(--target-min\)/);
    expect(footerLinkRule).toMatch(/min-width\s*:\s*var\(--target-min\)/);

    for (const selector of [".ws-pane-toggle-btn", ".ws-listen-btn", ".ws-tts-lang-select"]) {
      const rule = extractCssRuleBody(stylesCss, selector);
      expect(rule, `${selector} min-height`).toMatch(/min-height\s*:\s*var\(--target-min\)/);
      expect(rule, `${selector} min-width`).toMatch(/min-width\s*:\s*var\(--target-min\)/);
    }

    const checkRowRule = extractCssRuleBody(stylesCss, ".check-row");
    expect(checkRowRule, ".check-row min-height").toMatch(/min-height\s*:\s*var\(--target-min\)/);

    const checkRowCheckboxRule = extractCssRuleBody(stylesCss, '.check-row input[type="checkbox"]');
    expect(checkRowCheckboxRule, '.check-row input[type="checkbox"] min-height').toMatch(
      /min-height\s*:\s*var\(--target-min\)/,
    );
    expect(checkRowCheckboxRule, '.check-row input[type="checkbox"] min-width').toMatch(
      /min-width\s*:\s*var\(--target-min\)/,
    );

    const rangeRule = extractCssRuleBody(stylesCss, 'input[type="range"]');
    expect(rangeRule, 'input[type="range"] min-height').toMatch(
      /min-height\s*:\s*var\(--target-min\)/,
    );
  });
});
