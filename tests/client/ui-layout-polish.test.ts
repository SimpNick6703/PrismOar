import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { App } from "../../src/client/App.js";
import { AppHeader } from "../../src/client/app/AppHeader.js";
import { BlueprintLanding } from "../../src/client/components/BlueprintLanding.js";
import { SettingsView } from "../../src/client/components/SettingsView.js";
import { LearningMapSvgContent } from "../../src/client/components/workspace/LearningMapSvgContent.js";
import {
  computeMapLayout,
  MAP_NODE_WIDTH,
  wrapNodeLabel,
} from "../../src/client/components/workspace/parsers.js";
import { WorkspaceToolbar } from "../../src/client/components/workspace/WorkspaceToolbar.js";
import { buildStarterLearningMap } from "../../src/shared/learning-map.js";

describe("learning map wrapping and edge-label collision prevention", () => {
  it("wraps long starter node titles across two lines without truncation", () => {
    expect(wrapNodeLabel("Elevated 502 Spike")).toEqual({
      lines: ["Elevated 502 Spike"],
      truncated: false,
    });
    expect(wrapNodeLabel("Upstream DNS TTL Drift")).toEqual({
      lines: ["Upstream DNS TTL", "Drift"],
      truncated: false,
    });
    expect(wrapNodeLabel("Connection Pool Exhaustion")).toEqual({
      lines: ["Connection Pool", "Exhaustion"],
      truncated: false,
    });
    expect(wrapNodeLabel("Rotate Opaque __Host- Session")).toEqual({
      lines: ["Rotate Opaque", "__Host- Session"],
      truncated: false,
    });

    const veryLong = wrapNodeLabel(
      "This is an extraordinarily long learning map checkpoint title exceeding two lines",
    );
    expect(veryLong.lines).toHaveLength(2);
    expect(veryLong.truncated).toBe(true);
    expect(veryLong.lines[1]?.endsWith("...")).toBe(true);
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
    expect(healthyHeaderHtml).not.toContain("api: ok");
    expect(healthyHeaderHtml).not.toContain("health-error-banner");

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
    expect(footerHtml).toContain(">Board Duel<");
    expect(footerHtml).not.toContain("minigame-dock");
    expect(appHtml).not.toContain("style=");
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
