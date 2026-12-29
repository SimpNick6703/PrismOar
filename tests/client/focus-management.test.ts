import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { errorEnvelope, okEnvelope } from "../../src/shared/api-envelope.js";
import type { CartridgeBundle } from "../../src/shared/cartridge-schema.js";
import {
  handleEscapeKey,
  resolveDisclosureFocusTarget,
  resolveListRemovalFocusIndex,
  resolvePopoverInitialFocusTarget,
  resolvePopoverReturnFocusTarget,
  shouldMoveFocusOnRouteChange,
} from "../../src/client/focus-management.js";
import { AuthPopover } from "../../src/client/components/AuthPopover.js";
import { LiveAnnouncer } from "../../src/client/components/LiveAnnouncer.js";
import { PanelHeader } from "../../src/client/components/PanelHeader.js";
import { ScrollableRegion } from "../../src/client/components/ScrollableRegion.js";
import { SettingsView } from "../../src/client/components/SettingsView.js";
import {
  deleteSavedByok,
  unlinkIdentity,
} from "../../src/client/components/settings/useSettingsData.js";
import { StatusBanner } from "../../src/client/components/StatusBanner.js";
import { resolveNextTabIndex } from "../../src/client/components/useAccessibleTabs.js";
import { ChatPane } from "../../src/client/components/workspace/ChatPane.js";
import { GitSnapshotPanel } from "../../src/client/components/workspace/GitSnapshotPanel.js";
import { StarterNotesPanel } from "../../src/client/components/workspace/StarterNotesPanel.js";
import { ThreadSidebar } from "../../src/client/components/workspace/ThreadSidebar.js";
import { WorkspaceToolbar } from "../../src/client/components/workspace/WorkspaceToolbar.js";
import { AuditDebugTab } from "../../src/client/components/admin/AuditDebugTab.js";
import { ObservabilityTab } from "../../src/client/components/admin/ObservabilityTab.js";
import { PromptsTab } from "../../src/client/components/admin/PromptsTab.js";
import { SettingsSecretsTab } from "../../src/client/components/admin/SettingsSecretsTab.js";

describe("focus-management pure resolvers", () => {
  it("resolves disclosure focus targets without stealing focus on passive/programmatic updates", () => {
    expect(resolveDisclosureFocusTarget(true, "none")).toBeNull();
    expect(resolveDisclosureFocusTarget(true, "programmatic")).toBeNull();
    expect(resolveDisclosureFocusTarget(true, "open-user")).toBe("panel");
    expect(resolveDisclosureFocusTarget(false, "close-user")).toBe("trigger");
    expect(resolveDisclosureFocusTarget(false, "programmatic")).toBeNull();
    expect(resolveDisclosureFocusTarget(false, "none")).toBeNull();
  });

  it("resolves post-removal focus index and falls back when below minFocusableCount", () => {
    expect(resolveListRemovalFocusIndex(0, 3)).toBe(0);
    expect(resolveListRemovalFocusIndex(2, 2)).toBe(1);
    expect(resolveListRemovalFocusIndex(0, 0)).toBeNull();
    expect(resolveListRemovalFocusIndex(-1, 2)).toBe(0);
    // AdminsTab: when only 1 admin remains, Remove is disabled so fallback to input
    expect(resolveListRemovalFocusIndex(1, 1, 2)).toBeNull();
    expect(resolveListRemovalFocusIndex(1, 2, 2)).toBe(1);
  });

  it("handles Escape key dismissal and ignores other keys", () => {
    const onDismiss = vi.fn();
    const focusTarget = vi.fn();

    expect(handleEscapeKey("Enter", onDismiss, focusTarget)).toBe(false);
    expect(onDismiss).not.toHaveBeenCalled();
    expect(focusTarget).not.toHaveBeenCalled();

    expect(handleEscapeKey("Escape", onDismiss, focusTarget)).toBe(true);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(focusTarget).toHaveBeenCalledTimes(1);
  });

  it("resolves popover initial focus target preferring first focusable child over panel container", () => {
    const firstLink = { id: "oauth-github" };
    const panel = { id: "auth-popover-panel" };

    expect(resolvePopoverInitialFocusTarget(firstLink, panel)).toBe(firstLink);
    expect(resolvePopoverInitialFocusTarget(null, panel)).toBe(panel);
    expect(resolvePopoverInitialFocusTarget(undefined, panel)).toBe(panel);
    expect(resolvePopoverInitialFocusTarget(null, null)).toBeNull();
  });

  it("resolves popover return focus target preferring connected invoker over header trigger fallback", () => {
    const connectedInvoker = { id: "mid-page-signin", isConnected: true };
    const disconnectedInvoker = { id: "unmounted-signin", isConnected: false };
    const headerTrigger = { id: "header-signin", isConnected: true };
    const disconnectedTrigger = { id: "header-signin", isConnected: false };

    expect(resolvePopoverReturnFocusTarget(connectedInvoker, headerTrigger)).toBe(connectedInvoker);
    expect(resolvePopoverReturnFocusTarget(disconnectedInvoker, headerTrigger)).toBe(headerTrigger);
    expect(resolvePopoverReturnFocusTarget(null, headerTrigger)).toBe(headerTrigger);
    expect(resolvePopoverReturnFocusTarget(disconnectedInvoker, disconnectedTrigger)).toBeNull();
  });

  it("determines when route changes should move focus to #main-content", () => {
    expect(shouldMoveFocusOnRouteChange(null, "overview")).toBe(false);
    expect(shouldMoveFocusOnRouteChange("overview", "overview")).toBe(false);
    expect(shouldMoveFocusOnRouteChange("overview", "workspace")).toBe(true);
    expect(shouldMoveFocusOnRouteChange("workspace", "overview")).toBe(true);
  });

  it("coordinates ThreadSidebar rename open, Escape/Cancel/Save close, and programmatic thread-switch reset", () => {
    // User activates Rename -> focus title input
    expect(resolveDisclosureFocusTarget(true, "open-user")).toBe("panel");
    // User presses Escape, clicks Cancel, or saves -> focus returns to Rename button
    const onDismiss = vi.fn();
    expect(handleEscapeKey("Escape", onDismiss)).toBe(true);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(resolveDisclosureFocusTarget(false, "close-user")).toBe("trigger");
    // Switching activeThreadId resets rename programmatically without stealing focus
    expect(resolveDisclosureFocusTarget(false, "programmatic")).toBeNull();
  });
});

describe("AuthPopover and SettingsView focus landmarks and unlink result", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders #auth-popover-panel with tabindex=-1 and region semantics for loading/empty and loaded states", () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(AuthPopover, {
        open: true,
        onOpenChange: () => {},
        me: null,
        providers: [],
        onToggleViewAs: () => {},
        onLogout: () => {},
      }),
    );
    expect(emptyHtml).toContain(
      'id="auth-popover-panel" class="auth-popover" tabindex="-1" role="region" aria-label="Sign in options"',
    );

    const loadedHtml = renderToStaticMarkup(
      createElement(AuthPopover, {
        open: true,
        onOpenChange: () => {},
        me: null,
        providers: [{ id: "github", displayName: "GitHub", iconKey: "github" }],
        onToggleViewAs: () => {},
        onLogout: () => {},
      }),
    );
    expect(loadedHtml).toContain(
      'id="auth-popover-panel" class="auth-popover" tabindex="-1" role="region" aria-label="Sign in options"',
    );
    expect(loadedHtml).toContain('href="/auth/github/login"');
  });

  it("renders SettingsView Connected Accounts panel with tabindex=-1 fallback and resolves OAuth unlink focus", async () => {
    const html = renderToStaticMarkup(
      createElement(SettingsView, { userAuditLogEnabled: false }),
    );
    expect(html).toContain('<div class="panel settings-card-wide" tabindex="-1">');
    expect(html).toContain("<h2>Connected Accounts</h2>");

    // 3 identities -> 2 remaining: focus adjacent Unlink button
    expect(resolveListRemovalFocusIndex(0, 2, 2)).toBe(0);
    expect(resolveListRemovalFocusIndex(2, 2, 2)).toBe(1);
    // 2 identities -> 1 remaining (disabled Unlink): focus Connected Accounts fallback
    expect(resolveListRemovalFocusIndex(0, 1, 2)).toBeNull();
    expect(resolveListRemovalFocusIndex(1, 1, 2)).toBeNull();

    vi.stubGlobal("document", { cookie: "__Host-csrf=test-csrf" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "DELETE" && url === "/api/me/identities/discord") {
          return new Response(
            JSON.stringify(okEnvelope({ requestId: "req-1", data: { unlinked: true }, message: "OK" })),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (method === "GET" && url === "/api/me/identities") {
          return new Response(
            JSON.stringify(
              okEnvelope({
                requestId: "req-2",
                data: [{ provider: "github", providerUserId: "gh_1", createdAt: 1_700_000_000_000 }],
                message: "OK",
              }),
            ),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify(
            errorEnvelope({
              requestId: "req-err",
              statusCode: 400,
              responseCode: "LAST_IDENTITY",
              message: "Cannot unlink last identity.",
              retryable: false,
            }),
          ),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }),
    );

    const setIdentities = vi.fn();
    const setAuditLogs = vi.fn();
    const setStatusMsg = vi.fn();

    const okResult = await unlinkIdentity("discord", {
      userAuditLogEnabled: false,
      setIdentities,
      setAuditLogs,
      setStatusMsg,
    });
    expect(okResult).toBe(true);

    const failResult = await unlinkIdentity("github", {
      userAuditLogEnabled: false,
      setIdentities,
      setAuditLogs,
      setStatusMsg,
    });
    expect(failResult).toBe(false);
  });

  it("renders SettingsView Hosted Credits panel with tabindex=-1 fallback and returns boolean from deleteSavedByok", async () => {
    const html = renderToStaticMarkup(
      createElement(SettingsView, { userAuditLogEnabled: false }),
    );
    expect(html).toContain(
      '<div class="panel" tabindex="-1"><div class="panel-head"><h2>Hosted Credits</h2>',
    );

    // Single saved BYOK button removed -> 0 remaining: focus Hosted Credits fallback
    expect(resolveListRemovalFocusIndex(0, 0)).toBeNull();

    vi.stubGlobal("document", { cookie: "__Host-csrf=test-csrf" });
    let deleteMode: "ok" | "error" | "abort" = "ok";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "DELETE" && url === "/api/settings/sarvam") {
          if (deleteMode === "abort") {
            throw new DOMException("The operation was aborted.", "AbortError");
          }
          if (deleteMode === "error") {
            return new Response(
              JSON.stringify(
                errorEnvelope({
                  requestId: "req-err",
                  statusCode: 500,
                  responseCode: "DELETE_FAILED",
                  message: "Failed to delete saved BYOK key.",
                  retryable: true,
                }),
              ),
              { status: 500, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify(okEnvelope({ requestId: "req-1", data: { deleted: true }, message: "OK" })),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (method === "GET" && url === "/api/me/credits") {
          return new Response(
            JSON.stringify(
              okEnvelope({
                requestId: "req-2",
                data: {
                  percentUsed: 10,
                  dailyLimitInr: 50,
                  expiresAt: "2026-12-31T00:00:00.000Z",
                  byokSaved: false,
                  byokExpiresAt: null,
                },
                message: "OK",
              }),
            ),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        throw new Error(`Unexpected request: ${method} ${url}`);
      }),
    );

    const setCredits = vi.fn();
    const setAuditLogs = vi.fn();
    const setStatusMsg = vi.fn();

    const okResult = await deleteSavedByok({
      userAuditLogEnabled: false,
      setCredits,
      setAuditLogs,
      setStatusMsg,
    });
    expect(okResult).toBe(true);

    deleteMode = "error";
    const errResult = await deleteSavedByok({
      userAuditLogEnabled: false,
      setCredits,
      setAuditLogs,
      setStatusMsg,
    });
    expect(errResult).toBe(false);

    deleteMode = "abort";
    const abortController = new AbortController();
    abortController.abort();
    const abortResult = await deleteSavedByok({
      userAuditLogEnabled: false,
      setCredits,
      setAuditLogs,
      setStatusMsg,
      signal: abortController.signal,
    });
    expect(abortResult).toBe(false);
  });
});

describe("shared accessibility primitives", () => {
  it("renders PanelHeader with semantic h2 and optional trailing slot", () => {
    const html = renderToStaticMarkup(
      createElement(
        PanelHeader,
        { title: "Hosted Credits" },
        createElement("span", { className: "tile-tag" }, "12% used"),
      ),
    );
    expect(html).toContain('<div class="panel-head"><h2>Hosted Credits</h2><span class="tile-tag">12% used</span></div>');
  });

  it("renders LiveAnnouncer for polite, assertive, and visuallyHidden modes", () => {
    const polite = renderToStaticMarkup(
      createElement(LiveAnnouncer, { message: "Saved prismoar-map.json", tone: "polite", visuallyHidden: true }),
    );
    expect(polite).toContain('class="sr-only"');
    expect(polite).toContain('role="status"');
    expect(polite).toContain('aria-live="polite"');
    expect(polite).toContain('aria-atomic="true"');
    expect(polite).toContain("Saved prismoar-map.json");

    const assertive = renderToStaticMarkup(
      createElement(LiveAnnouncer, { message: "Could not load Board Duel.", tone: "assertive" }),
    );
    expect(assertive).toContain('role="alert"');
    expect(assertive).toContain('aria-live="assertive"');
  });

  it("renders StatusBanner with polite and assertive tones", () => {
    const polite = renderToStaticMarkup(
      createElement(StatusBanner, { message: "Copied URL.", tone: "polite" }),
    );
    expect(polite).toContain('role="status"');
    expect(polite).toContain('aria-live="polite"');
    expect(polite).toContain('aria-atomic="true"');
    expect(polite).toContain("Copied URL.");

    const assertive = renderToStaticMarkup(
      createElement(StatusBanner, { message: "Invalid commit SHA", tone: "assertive" }),
    );
    expect(assertive).toContain('role="alert"');
    expect(assertive).toContain('aria-live="assertive"');
    expect(assertive).toContain("Invalid commit SHA");
  });

  it("renders ScrollableRegion as div and pre with tabIndex=0, role, and aria-label", () => {
    const divHtml = renderToStaticMarkup(
      createElement(
        ScrollableRegion,
        { className: "diff-table-scroll", label: "Prompt split diff table" },
        createElement("div", null, "rows"),
      ),
    );
    expect(divHtml).toContain('<div class="scrollable-region diff-table-scroll" tabindex="0" role="region" aria-label="Prompt split diff table">');

    const preHtml = renderToStaticMarkup(
      createElement(
        ScrollableRegion,
        { as: "pre", className: "file-preview", label: "Request debug JSON output" },
        "{}",
      ),
    );
    expect(preHtml).toContain('<pre class="scrollable-region file-preview" tabindex="0" role="region" aria-label="Request debug JSON output">{}</pre>');
  });

  it("forwards optional lang on ScrollableRegion div and pre and omits blank values", () => {
    const divLangHtml = renderToStaticMarkup(
      createElement(
        ScrollableRegion,
        { className: "ws-doc-preview", label: "Extracted document preview", lang: "hi-IN" },
        createElement("p", null, "नमस्ते"),
      ),
    );
    expect(divLangHtml).toContain(
      '<div class="scrollable-region ws-doc-preview" tabindex="0" role="region" aria-label="Extracted document preview" lang="hi-IN">',
    );

    const preLangHtml = renderToStaticMarkup(
      createElement(
        ScrollableRegion,
        { as: "pre", className: "file-preview", label: "Extracted raw text", lang: " bn-IN " },
        "নমস্কার",
      ),
    );
    expect(preLangHtml).toContain(
      '<pre class="scrollable-region file-preview" tabindex="0" role="region" aria-label="Extracted raw text" lang="bn-IN">নমস্কার</pre>',
    );

    const blankDivHtml = renderToStaticMarkup(
      createElement(
        ScrollableRegion,
        { className: "ws-doc-preview", label: "Extracted document preview", lang: "   " },
        createElement("p", null, "Fallback"),
      ),
    );
    expect(blankDivHtml).toContain(
      '<div class="scrollable-region ws-doc-preview" tabindex="0" role="region" aria-label="Extracted document preview">',
    );
    expect(blankDivHtml).not.toContain("lang=");

    const blankPreHtml = renderToStaticMarkup(
      createElement(
        ScrollableRegion,
        { as: "pre", className: "file-preview", label: "Extracted raw text", lang: "" },
        "plain",
      ),
    );
    expect(blankPreHtml).toContain(
      '<pre class="scrollable-region file-preview" tabindex="0" role="region" aria-label="Extracted raw text">plain</pre>',
    );
    expect(blankPreHtml).not.toContain("lang=");
  });
});

describe("useAccessibleTabs and StarterNotesPanel", () => {
  it("resolves ArrowRight, ArrowLeft, Home, and End tab indices with wrap-around", () => {
    expect(resolveNextTabIndex(0, "ArrowRight", 3)).toBe(1);
    expect(resolveNextTabIndex(2, "ArrowRight", 3)).toBe(0);
    expect(resolveNextTabIndex(0, "ArrowLeft", 3)).toBe(2);
    expect(resolveNextTabIndex(2, "Home", 3)).toBe(0);
    expect(resolveNextTabIndex(0, "End", 3)).toBe(2);
    expect(resolveNextTabIndex(0, "Tab", 3)).toBeNull();
    expect(resolveNextTabIndex(0, "ArrowRight", 0)).toBeNull();

    // AdminConsole 7-tab wrap-around navigation
    expect(resolveNextTabIndex(0, "ArrowRight", 7)).toBe(1);
    expect(resolveNextTabIndex(6, "ArrowRight", 7)).toBe(0);
    expect(resolveNextTabIndex(0, "ArrowLeft", 7)).toBe(6);
    expect(resolveNextTabIndex(3, "Home", 7)).toBe(0);
    expect(resolveNextTabIndex(0, "End", 7)).toBe(6);
  });

  it("renders StarterNotesPanel as a section landmark with linked tablist and focusable tabpanel", () => {
    const files: CartridgeBundle["files"] = [
      { path: "README.md", content: "# Overview" },
      { path: "nodes/n1.md", content: "Details" },
    ];
    const html = renderToStaticMarkup(
      createElement(StarterNotesPanel, {
        files,
        open: true,
        selectedNodeId: "n1",
        activeStarterFile: files[0] ?? null,
        onToggleOpen: () => {},
        onSelectFilePath: () => {},
      }),
    );
    expect(html).toContain('<section class="ws-starter-notes" aria-label="Starter notes and files">');
    expect(html).not.toContain('<div class="ws-starter-notes"');
    expect(html).toContain('role="tablist"');

    const panelIdMatch = html.match(/<div class="ws-file-viewer" id="([^"]+)" role="tabpanel" aria-labelledby="([^"]+)" tabindex="0">/);
    expect(panelIdMatch).not.toBeNull();
    const panelId = panelIdMatch?.[1] ?? "";
    const activeTabId = panelIdMatch?.[2] ?? "";
    expect(html).toContain(`id="${activeTabId}" role="tab" aria-selected="true" aria-controls="${panelId}" tabindex="0"`);
    expect(html).toContain(`role="tab" aria-selected="false" aria-controls="${panelId}" tabindex="-1"`);
  });
});

describe("GitSnapshotPanel, ThreadSidebar, ChatPane, WorkspaceToolbar, and Admin tabs accessibility", () => {
  it("renders GitSnapshotPanel without live region on root section and binds hint + error on commit SHA input", () => {
    const html = renderToStaticMarkup(
      createElement(GitSnapshotPanel, {
        state: {
          kind: "prepared",
          threadId: "thr_1",
          repoName: "prismoar-snap-1",
          branch: "main",
          contentSha256: "abcdef0123456789abcdef0123456789",
          expiresAt: 1_800_000_000_000,
          remoteUrl: "https://example.invalid/repo.git",
          finalizedHeadSha: null,
        },
        finalizing: false,
        finalizeError: "SHA must be 7-64 hex characters.",
        onFinalizeHead: async () => false,
        onDismiss: () => {},
      }),
    );
    expect(html).toContain('<section class="ws-git-panel" aria-label="Git snapshot status">');
    expect(html).not.toContain('<section class="ws-git-panel" role=');
    expect(html).toContain("7-64 hexadecimal characters after git push");
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('role="alert">SHA must be 7-64 hex characters.</p>');
    const describedMatch = html.match(/aria-describedby="([^"]+)-hint \1-error"/);
    expect(describedMatch).not.toBeNull();
  });

  it("renders ThreadSidebar with named section, h2 headings, and no duplicate role=status on exportStatus", () => {
    const html = renderToStaticMarkup(
      createElement(ThreadSidebar, {
        signedIn: true,
        threads: [{ id: "t1", title: "Thread 1", mode: "guided_chat", lastActivityAt: 1_700_000_000_000 }],
        activeThreadId: "t1",
        starters: [],
        activeTopicTitle: "Thread 1",
        searchNote: null,
        exportStatus: "Saved prismoar-map.json",
        renaming: false,
        renameError: null,
        onNewThread: async () => {},
        onOpenThread: async () => {},
        onRenameThread: async () => true,
        onDeleteThread: async () => true,
        onSwitchStarter: () => {},
        onSearchTranscript: async () => {},
      }),
    );
    expect(html).toContain('<section class="ws-col ws-sidebar" aria-label="Workspace threads">');
    expect(html).not.toContain("<aside");
    expect(html).toContain('<h2 class="starter-meta">THREADS</h2>');
    expect(html).toContain('<h2 class="starter-meta">SEARCH (FTS5)</h2>');
    expect(html).toContain('<span class="tile-tag">Saved prismoar-map.json</span>');
    expect(html).not.toContain('<span class="tile-tag" role="status"');
  });

  it("aligns label-in-name on ChatPane sending button and WorkspaceToolbar Import JSON file input", () => {
    const chatHtml = renderToStaticMarkup(
      createElement(ChatPane, {
        lastRequestId: null,
        activeTopicTitle: "Topic",
        signedIn: true,
        messages: [],
        sending: true,
        prefillRequest: null,
        onSubmitMessage: async () => true,
      }),
    );
    expect(chatHtml).toContain('aria-label="Sending message"');
    expect(chatHtml).toContain('role="log" aria-label="Conversation history" aria-live="polite"');

    const toolbarIdle = renderToStaticMarkup(
      createElement(WorkspaceToolbar, {
        leftCollapsed: false,
        onToggleLeft: () => {},
        orientation: "LR",
        onSelectOrientation: () => {},
        chatCollapsed: false,
        onToggleChat: () => {},
        signedIn: true,
        activeThreadId: "t1",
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
    expect(toolbarIdle).toContain('aria-label="Import JSON, thread file"');

    const toolbarBusy = renderToStaticMarkup(
      createElement(WorkspaceToolbar, {
        leftCollapsed: false,
        onToggleLeft: () => {},
        orientation: "LR",
        onSelectOrientation: () => {},
        chatCollapsed: false,
        onToggleChat: () => {},
        signedIn: true,
        activeThreadId: "t1",
        models: [],
        selectedModel: "sarvam-105b",
        onSelectModel: () => {},
        credits: null,
        importing: true,
        preparingGitSnapshot: false,
        onImportJsonFile: async () => {},
        onPrepareGitSnapshot: async () => {},
        onExportJson: () => {},
        workspaceError: null,
        onDismissError: () => {},
      }),
    );
    expect(toolbarBusy).toContain('aria-label="Importing..., thread file"');
  });

  it("renders contextual row button aria-labels and ScrollableRegion in Admin tabs", () => {
    const otlpHtml = renderToStaticMarkup(
      createElement(ObservabilityTab, {
        destinations: [
          {
            id: "d1",
            name: "Grafana Tempo",
            enabled: true,
            endpointUrl: "https://tempo.invalid",
            authHeaderName: "Authorization",
            hasAuth: true,
          },
        ],
        name: "",
        url: "",
        auth: "",
        onNameChange: () => {},
        onUrlChange: () => {},
        onAuthChange: () => {},
        onAdd: () => {},
        onTest: () => {},
      }),
    );
    expect(otlpHtml).toContain('aria-label="Test Grafana Tempo"');

    const settingsHtml = renderToStaticMarkup(
      createElement(SettingsSecretsTab, {
        mode: "settings",
        settings: [{ key: "moderation_enabled", value_json: "true", description: "Toggle moderation" }],
        secrets: [],
        secretKey: "",
        secretVal: "",
        onUpdateSetting: () => {},
        onSecretKeyChange: () => {},
        onSecretValChange: () => {},
        onUpsertSecret: () => {},
      }),
    );
    expect(settingsHtml).toContain('aria-label="Edit (true) for moderation_enabled"');

    const debugHtml = renderToStaticMarkup(
      createElement(AuditDebugTab, {
        mode: "debug",
        auditLogs: [],
        debugId: "req_1",
        debugJson: '{"ok":true}',
        onDebugIdChange: () => {},
        onLookupDebug: () => {},
      }),
    );
    expect(debugHtml).toContain('<pre class="scrollable-region file-preview" tabindex="0" role="region" aria-label="Request debug JSON output">');

    const promptsHtml = renderToStaticMarkup(
      createElement(PromptsTab, {
        prompts: [{ slug: "mentor", title: "Mentor", active_version_id: "v1" }],
        selectedSlug: "mentor",
        versions: [
          {
            id: "v1",
            version_number: 1,
            content_md: "old",
            status: "active",
            created_at: 1_700_000_000_000,
          },
        ],
        draftMd: "new",
        changeSummary: "update",
        onSelectPrompt: () => {},
        onDraftChange: () => {},
        onChangeSummaryChange: () => {},
        onPublish: () => {},
      }),
    );
    expect(promptsHtml).toContain("<h2>Prompts</h2>");
    expect(promptsHtml).toContain("<h2>mentor</h2>");
    expect(promptsHtml).toContain('<pre class="scrollable-region file-preview" tabindex="0" role="region" aria-label="Draft prompt diff preview">');
  });
});

interface MockElementNode {
  readonly type?: unknown;
  readonly props?: Record<string, unknown>;
}

function findElementNode(
  node: unknown,
  predicate: (el: MockElementNode) => boolean,
): MockElementNode | null {
  if (node === null || node === undefined || typeof node !== "object") {
    return null;
  }
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElementNode(child, predicate);
      if (found !== null) {
        return found;
      }
    }
    return null;
  }
  const el = node as MockElementNode;
  if (predicate(el)) {
    return el;
  }
  if (el.props !== undefined && "children" in el.props) {
    return findElementNode(el.props.children, predicate);
  }
  return null;
}

function createHookHarness() {
  const refSlots: Array<{ current: unknown }> = [];
  const callbackSlots: Array<{ fn: unknown; deps: readonly unknown[] }> = [];
  const effectSlots: Array<{
    deps: readonly unknown[] | undefined;
    cleanup: (() => void) | void;
  }> = [];
  let refIdx = 0;
  let callbackIdx = 0;
  let effectIdx = 0;
  let pendingEffects: Array<() => void> = [];

  return {
    beginRender(): void {
      refIdx = 0;
      callbackIdx = 0;
      effectIdx = 0;
      pendingEffects = [];
    },
    flushEffects(): void {
      const toRun = pendingEffects;
      pendingEffects = [];
      for (const run of toRun) {
        run();
      }
    },
    cleanupAll(): void {
      for (const slot of effectSlots) {
        slot.cleanup?.();
      }
    },
    getRef<T>(index: number): { current: T } {
      return refSlots[index] as { current: T };
    },
    async mockReact(): Promise<void> {
      const actualReact = await vi.importActual<typeof import("react")>("react");
      vi.doMock("react", () => ({
        ...actualReact,
        useRef: <T,>(initial: T): { current: T } => {
          const idx = refIdx++;
          if (refSlots[idx] === undefined) {
            refSlots[idx] = { current: initial };
          }
          return refSlots[idx] as { current: T };
        },
        useCallback: <T extends (...args: never[]) => unknown>(
          fn: T,
          deps: readonly unknown[],
        ): T => {
          const idx = callbackIdx++;
          const prev = callbackSlots[idx];
          if (
            prev !== undefined &&
            prev.deps.length === deps.length &&
            prev.deps.every((d, i) => Object.is(d, deps[i]))
          ) {
            return prev.fn as T;
          }
          callbackSlots[idx] = { fn, deps: [...deps] };
          return fn;
        },
        useEffect: (effect: () => (() => void) | void, deps?: readonly unknown[]): void => {
          const idx = effectIdx++;
          const prev = effectSlots[idx];
          const changed =
            prev === undefined ||
            deps === undefined ||
            prev.deps === undefined ||
            prev.deps.length !== deps.length ||
            deps.some((d, i) => !Object.is(d, prev.deps?.[i]));
          if (changed) {
            pendingEffects.push(() => {
              prev?.cleanup?.();
              const cleanup = effect();
              effectSlots[idx] = { deps: deps ? [...deps] : undefined, cleanup };
            });
          }
        },
      }));
    },
  };
}

describe("useRouteFocus, AuthPopover action focus, and WorkspaceToolbar close focus", () => {
  afterEach(() => {
    vi.doUnmock("react");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("skips initial page load in useRouteFocus and focuses mainRef only on subsequent route changes", async () => {
    const harness = createHookHarness();
    vi.resetModules();
    await harness.mockReact();

    try {
      const { useRouteFocus } = await import("../../src/client/focus-management.js");
      const focusMain = vi.fn();
      const mainRef = { current: { focus: focusMain } as unknown as HTMLElement };

      // Initial mount: do not steal focus from document start / skip link.
      harness.beginRender();
      useRouteFocus("overview", mainRef);
      harness.flushEffects();
      expect(focusMain).not.toHaveBeenCalled();

      // Re-render with same route: still do not call focus.
      harness.beginRender();
      useRouteFocus("overview", mainRef);
      harness.flushEffects();
      expect(focusMain).not.toHaveBeenCalled();

      // Subsequent route change (navigate or popstate): move focus to #main-content.
      harness.beginRender();
      useRouteFocus("workspace", mainRef);
      harness.flushEffects();
      expect(focusMain).toHaveBeenCalledTimes(1);

      // Returning via browser Back / popstate: move focus to #main-content again.
      harness.beginRender();
      useRouteFocus("overview", mainRef);
      harness.flushEffects();
      expect(focusMain).toHaveBeenCalledTimes(2);
    } finally {
      harness.cleanupAll();
    }
  });

  it("restores focus to AuthPopover trigger when activating View as User or Sign out", async () => {
    const harness = createHookHarness();
    vi.resetModules();
    await harness.mockReact();
    vi.stubGlobal("document", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      activeElement: null,
      body: {},
    });

    try {
      const { AuthPopover } = await import("../../src/client/components/AuthPopover.js");
      const onOpenChange = vi.fn();
      const onToggleViewAs = vi.fn();
      const onLogout = vi.fn();
      const focusTrigger = vi.fn();

      const props = {
        open: true,
        onOpenChange,
        me: {
          user: { id: "u1", displayName: "Admin", avatarUrl: null },
          actualRole: "admin" as const,
          effectiveRole: "admin" as const,
          previewRole: null,
        },
        providers: [],
        onToggleViewAs,
        onLogout,
      };

      harness.beginRender();
      const tree = AuthPopover(props);
      // Ref slot 1 is triggerRef in AuthPopover (controlRef=0, triggerRef=1, panelRef=2).
      harness.getRef<HTMLButtonElement | null>(1).current = {
        isConnected: true,
        focus: focusTrigger,
      } as unknown as HTMLButtonElement;
      harness.flushEffects();

      const viewAsBtn = findElementNode(
        tree,
        (el) => el.type === "button" && el.props?.children === "View as User",
      );
      expect(viewAsBtn).not.toBeNull();
      (viewAsBtn?.props?.onClick as (() => void) | undefined)?.();
      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(onToggleViewAs).toHaveBeenCalledWith("enter");
      expect(focusTrigger).toHaveBeenCalledTimes(1);

      const signOutBtn = findElementNode(
        tree,
        (el) => el.type === "button" && el.props?.children === "Sign out",
      );
      expect(signOutBtn).not.toBeNull();
      (signOutBtn?.props?.onClick as (() => void) | undefined)?.();
      expect(onOpenChange).toHaveBeenCalledTimes(2);
      expect(onLogout).toHaveBeenCalledTimes(1);
      expect(focusTrigger).toHaveBeenCalledTimes(2);
    } finally {
      harness.cleanupAll();
    }
  });

  it("closes WorkspaceToolbar export menu and restores focus to exportSummaryRef on actions and Escape", async () => {
    const harness = createHookHarness();
    vi.resetModules();
    await harness.mockReact();

    const keydownListeners = new Set<(event: KeyboardEvent) => void>();
    vi.stubGlobal("window", {
      addEventListener: vi.fn((type: string, listener: (event: KeyboardEvent) => void) => {
        if (type === "keydown") {
          keydownListeners.add(listener);
        }
      }),
      removeEventListener: vi.fn((type: string, listener: (event: KeyboardEvent) => void) => {
        if (type === "keydown") {
          keydownListeners.delete(listener);
        }
      }),
    });

    try {
      const { WorkspaceToolbar } = await import(
        "../../src/client/components/workspace/WorkspaceToolbar.js"
      );
      const onExportJson = vi.fn();
      const onImportJsonFile = vi.fn(async () => {});
      const onPrepareGitSnapshot = vi.fn(async () => {});
      const focusSummaryA = vi.fn();
      const focusSummaryB = vi.fn();
      const summaryRefA = { current: { focus: focusSummaryA } as unknown as HTMLElement };
      const summaryRefB = { current: { focus: focusSummaryB } as unknown as HTMLElement };

      const baseProps = {
        leftCollapsed: false,
        onToggleLeft: () => {},
        orientation: "LR" as const,
        onSelectOrientation: () => {},
        chatCollapsed: false,
        onToggleChat: () => {},
        signedIn: true,
        activeThreadId: "thr_1",
        models: [],
        selectedModel: "sarvam-105b",
        onSelectModel: () => {},
        credits: null,
        importing: false,
        preparingGitSnapshot: false,
        onImportJsonFile,
        onPrepareGitSnapshot,
        onExportJson,
        workspaceError: null,
        onDismissError: () => {},
        exportSummaryRef: summaryRefA,
      };

      harness.beginRender();
      const tree = WorkspaceToolbar(baseProps);
      const mockDetails = { open: true } as unknown as HTMLDetailsElement;
      // Ref slot 0 is exportMenuRef in WorkspaceToolbar.
      harness.getRef<HTMLDetailsElement | null>(0).current = mockDetails;
      harness.flushEffects();

      // Export JSON action closes details and focuses summary.
      const exportBtn = findElementNode(
        tree,
        (el) => el.type === "button" && el.props?.children === "Export JSON",
      );
      expect(exportBtn).not.toBeNull();
      (exportBtn?.props?.onClick as (() => void) | undefined)?.();
      expect(onExportJson).toHaveBeenCalledTimes(1);
      expect(mockDetails.open).toBe(false);
      expect(focusSummaryA).toHaveBeenCalledTimes(1);

      // Import JSON action closes details and focuses summary.
      mockDetails.open = true;
      const fileInput = findElementNode(
        tree,
        (el) => el.type === "input" && el.props?.type === "file",
      );
      expect(fileInput).not.toBeNull();
      const fakeFile = new File(["{}"], "map.json", { type: "application/json" });
      const fakeTarget = { files: [fakeFile], value: "map.json" };
      (fileInput?.props?.onChange as ((event: { target: typeof fakeTarget }) => void) | undefined)?.({
        target: fakeTarget,
      });
      expect(mockDetails.open).toBe(false);
      expect(onImportJsonFile).toHaveBeenCalledWith(fakeFile);
      expect(focusSummaryA).toHaveBeenCalledTimes(2);

      // Git Snapshot action closes details and focuses summary.
      mockDetails.open = true;
      const gitBtn = findElementNode(
        tree,
        (el) => el.type === "button" && el.props?.children === "Git Snapshot",
      );
      expect(gitBtn).not.toBeNull();
      (gitBtn?.props?.onClick as (() => void) | undefined)?.();
      expect(mockDetails.open).toBe(false);
      expect(onPrepareGitSnapshot).toHaveBeenCalledTimes(1);
      expect(focusSummaryA).toHaveBeenCalledTimes(3);

      // Re-rendering with a new exportSummaryRef re-binds Escape listener so it does not read a stale ref.
      harness.beginRender();
      WorkspaceToolbar({ ...baseProps, exportSummaryRef: summaryRefB });
      harness.flushEffects();

      mockDetails.open = true;
      for (const listener of keydownListeners) {
        listener({ key: "Escape" } as KeyboardEvent);
      }
      expect(mockDetails.open).toBe(false);
      expect(focusSummaryB).toHaveBeenCalledTimes(1);
      expect(focusSummaryA).toHaveBeenCalledTimes(3);
    } finally {
      harness.cleanupAll();
    }
  });
});
