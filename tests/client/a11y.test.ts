import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { CartridgeBundle } from "../../src/shared/cartridge-schema.js";
import { App, getDocumentTitle, ROUTE_META, type RouteTab } from "../../src/client/App.js";
import { AdminConsole } from "../../src/client/components/AdminConsole.js";
import { BlueprintLanding } from "../../src/client/components/BlueprintLanding.js";
import { CircuitMiniGame } from "../../src/client/components/CircuitMiniGame.js";
import { CircuitMiniGamePanel } from "../../src/client/components/CircuitMiniGamePanel.js";
import { FormField } from "../../src/client/components/FormField.js";
import { SettingsView } from "../../src/client/components/SettingsView.js";
import { SplitDiffDemo } from "../../src/client/components/SplitDiffDemo.js";
import { WorkspaceView } from "../../src/client/components/WorkspaceView.js";

const SAMPLE_BUNDLE: CartridgeBundle = {
  id: "starter-test",
  title: "Outage Root Cause Investigation Lab",
  mode: "diagnose",
  graph: {
    nodes: [
      { id: "n1", label: "Observe 502 spike", kind: "start" },
      { id: "n2", label: "Verify rollback", kind: "goal" },
    ],
    edges: [{ src: "n1", dst: "n2", label: "inspect", probability: 0.7 }],
  },
  files: [],
};

describe("FormField accessibility", () => {
  it("associates visible label htmlFor with control id via useId()", () => {
    const html = renderToStaticMarkup(
      createElement(FormField, {
        label: "Provider API key",
        hint: "Stored in session only.",
        children: ({ id, describedById }) =>
          createElement("input", {
            id,
            type: "password",
            "aria-describedby": describedById,
          }),
      }),
    );

    const forMatch = html.match(/<label for="([^"]+)" class="field-label">Provider API key<\/label>/);
    expect(forMatch).not.toBeNull();
    const controlId = forMatch?.[1] ?? "";
    expect(controlId.length).toBeGreaterThan(0);
    expect(html).toContain(`id="${controlId}"`);
    expect(html).toContain(`aria-describedby="${controlId}-hint"`);
    expect(html).toContain(`id="${controlId}-hint"`);
  });

  it("renders sr-only label when visuallyHidden is true", () => {
    const html = renderToStaticMarkup(
      createElement(FormField, {
        label: "Conversation message",
        visuallyHidden: true,
        children: ({ id }) => createElement("input", { id, type: "text" }),
      }),
    );

    expect(html).toContain('class="sr-only">Conversation message</label>');
    const forMatch = html.match(/for="([^"]+)"/);
    expect(forMatch).not.toBeNull();
    expect(html).toContain(`id="${forMatch?.[1] ?? ""}"`);
  });

  it("binds error alone and combined hint + error with deterministic IDs, aria-describedby, aria-invalid, and role=alert", () => {
    const errorOnlyHtml = renderToStaticMarkup(
      createElement(FormField, {
        id: "sha-only",
        label: "Commit SHA",
        error: "Invalid SHA",
        children: ({ id, describedById, invalid }) =>
          createElement("input", {
            id,
            type: "text",
            "aria-describedby": describedById,
            "aria-invalid": invalid || undefined,
          }),
      }),
    );
    expect(errorOnlyHtml).toContain('aria-describedby="sha-only-error"');
    expect(errorOnlyHtml).toContain('aria-invalid="true"');
    expect(errorOnlyHtml).toContain('<p id="sha-only-error" class="starter-error-detail" role="alert">Invalid SHA</p>');

    const combinedHtml = renderToStaticMarkup(
      createElement(FormField, {
        id: "sha-both",
        label: "Commit SHA",
        hint: "7-64 hexadecimal characters after git push",
        error: "Must be hex",
        children: ({ id, describedById, invalid }) =>
          createElement("input", {
            id,
            type: "text",
            "aria-describedby": describedById,
            "aria-invalid": invalid || undefined,
          }),
      }),
    );
    expect(combinedHtml).toContain('aria-describedby="sha-both-hint sha-both-error"');
    expect(combinedHtml).toContain('aria-invalid="true"');
    expect(combinedHtml).toContain('<span id="sha-both-hint" class="starter-meta">7-64 hexadecimal characters after git push</span>');
    expect(combinedHtml).toContain('<p id="sha-both-error" class="starter-error-detail" role="alert">Must be hex</p>');
  });
});

describe("Route metadata, landmarks, and single h1 per view", () => {
  it("resolves unique route titles ending in PrismOar for all routes and auth fallbacks", () => {
    const routes: readonly RouteTab[] = [
      "overview",
      "workspace",
      "diff",
      "settings",
      "admin",
      "privacy",
      "terms",
    ];
    const titles = routes.map((r) => getDocumentTitle(r, { effectiveRole: "admin" }));
    expect(new Set(titles).size).toBe(routes.length);
    for (const title of titles) {
      expect(title.endsWith("PrismOar")).toBe(true);
    }
    expect(Object.keys(ROUTE_META)).toHaveLength(7);
    expect(getDocumentTitle("settings", null)).toBe("Sign In Required - PrismOar");
    expect(getDocumentTitle("admin", { effectiveRole: "user" })).toBe(
      "Admin Access Required - PrismOar",
    );
  });

  it("renders skip link before header, main target, aria-current, and ARIA topbar states in App", () => {
    const html = renderToStaticMarkup(createElement(App));
    const skipIdx = html.indexOf('class="skip-link" href="#main-content"');
    const headerIdx = html.indexOf('<header class="topbar"');
    expect(skipIdx).toBeGreaterThan(-1);
    expect(headerIdx).toBeGreaterThan(skipIdx);
    expect(html).toContain('<main id="main-content" tabindex="-1"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('aria-pressed="false">Soft Light theme</button>');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-controls="auth-popover-panel"');
    expect(html).not.toContain('role="menu"');
    expect(html).toContain('role="status" aria-live="polite"');
    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
    const mainMatch = html.match(/<main[^>]*>([\s\S]*?)<\/main>/);
    expect(mainMatch).not.toBeNull();
    const mainHtml = mainMatch?.[1] ?? "";
    expect(mainHtml).toContain('<section class="overview-duel-rail" aria-label="Optional mini-game">');
    expect(mainHtml).not.toContain("<aside");
  });

  it("renders aria-pressed on BlueprintLanding mode pills, manifest starter titles, and semantic h2 recent heading", () => {
    const html = renderToStaticMarkup(
      createElement(BlueprintLanding, {
        signedIn: false,
        recentPaths: [],
        onStartCustomPath: () => undefined,
        onOpenRecentPath: () => undefined,
        onOpenStarter: (_starterId: string) => undefined,
        onSignInClick: () => undefined,
      }),
    );
    expect(html).toContain('aria-pressed="true">Guided Chat</button>');
    expect(html).toContain('aria-pressed="false">Diagnose</button>');
    expect(html).toContain('aria-pressed="false">Quest</button>');
    expect(html).toContain("Outage Root-Cause Lab");
    expect(html).toContain("System Design Tradeoff Graph");
    expect(html).toContain("Auth &amp; Edge Security Walkthrough");
    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);

    const signedInHtml = renderToStaticMarkup(
      createElement(BlueprintLanding, {
        signedIn: true,
        recentPaths: [
          {
            id: "thr-1",
            title: "Caching Strategy",
            mode: "guided_chat",
            lastActivityAt: Date.UTC(2026, 11, 26, 12, 0, 0),
          },
        ],
        onStartCustomPath: () => undefined,
        onOpenRecentPath: () => undefined,
        onOpenStarter: (_starterId: string) => undefined,
        onSignInClick: () => undefined,
      }),
    );
    expect(signedInHtml).toContain('<h2 class="starter-meta recent-heading">Recent paths</h2>');
  });
});

describe("WorkspaceView Learning Map and composer accessibility", () => {
  it("uses role=group on SVG, role=button and full aria-label on node rects, pan buttons, and labeled composer", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspaceView, {
        starters: [SAMPLE_BUNDLE],
        activeBundle: SAMPLE_BUNDLE,
        onSelectBundle: () => undefined,
      }),
    );

    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(html).toContain('<h1 class="sr-only">Workspace: Outage Root Cause Investigation Lab</h1>');
    expect(html).toContain('class="ws-pan-svg"');
    expect(html).toContain('role="group" aria-label="Interactive state-machine learning map"');
    expect(html).not.toContain('role="img"');
    expect(html).toContain('role="region" aria-label="Learning map viewport"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('aria-label="Pan left"');
    expect(html).toContain('aria-label="Pan up"');
    expect(html).toContain('aria-label="Pan down"');
    expect(html).toContain('aria-label="Pan right"');
    expect(html).toContain('<rect role="button" tabindex="0" aria-pressed="true" aria-label="Observe 502 spike, start [done]"');
    expect(html).toContain('<rect role="button" tabindex="0" aria-pressed="false" aria-label="Verify rollback, goal [active]"');
    expect(html).toContain('<text aria-hidden="true"');
    expect(html).not.toContain('aria-labelledby="');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('role="status" aria-live="polite"');

    const composerLabel = html.match(
      /<label for="([^"]+)" class="sr-only">Conversation message<\/label>/,
    );
    expect(composerLabel).not.toBeNull();
    expect(html).toContain(`id="${composerLabel?.[1] ?? ""}"`);
  });
});

describe("SettingsView and AdminConsole accessibility", () => {
  it("renders single h1, live status region, and FormField label in SettingsView", () => {
    const html = renderToStaticMarkup(
      createElement(SettingsView, { userAuditLogEnabled: false }),
    );

    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(html).toContain("<h1>Settings &amp; Credentials</h1>");
    expect(html).toContain("<h2>Hosted Credits</h2>");
    expect(html).toContain("<h2>BYOK API Key</h2>");
    expect(html).toContain("<h2>Preferences</h2>");
    expect(html).toContain("<h2>Speech (Bulbul TTS)</h2>");
    expect(html).toContain("<h2>Connected Accounts</h2>");
    expect(html).toContain('role="status" aria-live="polite"');
    const byokLabel = html.match(
      /<label for="([^"]+)" class="field-label">Provider API key<\/label>/,
    );
    expect(byokLabel).not.toBeNull();
    expect(html).toContain(`id="${byokLabel?.[1] ?? ""}"`);
  });

  it("renders single h1, live status region, ARIA tablist/tabs/tabpanel, and FormField labels in AdminConsole", () => {
    const html = renderToStaticMarkup(createElement(AdminConsole));

    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(html).toContain("<h1>Admin Console</h1>");
    expect(html).toContain('role="status" aria-live="polite"');
    expect(html).toContain(
      '<div class="hero-actions admin-tab-bar" role="tablist" aria-label="Admin console sections">',
    );
    expect(html).not.toContain("aria-pressed=");

    const panelMatch = html.match(
      /<div id="([^"]+)" role="tabpanel" aria-labelledby="([^"]+)" tabindex="0">/,
    );
    expect(panelMatch).not.toBeNull();
    const panelId = panelMatch?.[1] ?? "";
    const activeTabId = panelMatch?.[2] ?? "";
    expect(panelId.length).toBeGreaterThan(0);
    expect(activeTabId.length).toBeGreaterThan(0);

    expect(html).toContain(
      `id="${activeTabId}" role="tab" aria-selected="true" aria-controls="${panelId}" tabindex="0"`,
    );
    expect(html).toContain(">Prompts</button>");

    const tabButtons = html.match(/role="tab"/g);
    expect(tabButtons).toHaveLength(7);

    for (const label of ["Settings", "Secrets", "OTLP", "Audit Logs", "Debug", "Admins"]) {
      expect(html).toContain(
        `role="tab" aria-selected="false" aria-controls="${panelId}" tabindex="-1" class="btn btn-sm">${label}</button>`,
      );
    }

    const promptLabel = html.match(
      /<label for="([^"]+)" class="field-label">Prompt template markdown<\/label>/,
    );
    expect(promptLabel).not.toBeNull();
    expect(html).toContain(`id="${promptLabel?.[1] ?? ""}"`);

    const summaryLabel = html.match(
      /<label for="([^"]+)" class="field-label">Change summary<\/label>/,
    );
    expect(summaryLabel).not.toBeNull();
    expect(html).toContain(`id="${summaryLabel?.[1] ?? ""}"`);
  });
});

describe("CircuitMiniGame and SplitDiffDemo accessibility", () => {
  it("renders disclosure ARIA attributes on Board Duel launcher and role=group on panel without aside", () => {
    const html = renderToStaticMarkup(createElement(CircuitMiniGame));
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-controls="board-duel-panel"');
    expect(html).toContain(">Board Duel</button>");
    expect(html).not.toContain("<aside");

    const panelHtml = renderToStaticMarkup(
      createElement(CircuitMiniGamePanel, {
        open: true,
        onHide: () => undefined,
      }),
    );
    expect(panelHtml).toContain(
      '<div role="group" id="board-duel-panel" class="minigame-popover" aria-label="Adjacent Alignment Duel vs AI">',
    );
    expect(panelHtml).not.toContain("<aside");
  });

  it("renders h1, aria-pressed toggle, caption, thead th scope=col, and non-color markers in SplitDiffDemo", () => {
    const html = renderToStaticMarkup(createElement(SplitDiffDemo));

    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(html).toContain("<h1>Prompt Split Diff Viewer</h1>");
    expect(html).toContain('aria-pressed="true">Hide unchanged lines</button>');
    expect(html).toContain("<h2>Markdown + XML Role Tags (Client-Side Diff · 0 ms Worker CPU)</h2>");
    expect(html).toContain('<div class="scrollable-region diff-table-scroll" tabindex="0" role="region" aria-label="Prompt split diff table">');
    expect(html).toContain('<caption class="sr-only">Side-by-side prompt revision comparison</caption>');
    expect(html).toContain("<thead>");
    expect(html.match(/<th scope="col"/g)).toHaveLength(4);
    expect(html).toContain('class="diff-marker diff-marker-add" aria-hidden="true">+</span>');
    expect(html).toContain('<span class="sr-only">Added: </span>');
    expect(html).toContain('class="diff-marker diff-marker-change" aria-hidden="true">~</span>');
    expect(html).toContain('<span class="sr-only">Changed: </span>');
  });
});
