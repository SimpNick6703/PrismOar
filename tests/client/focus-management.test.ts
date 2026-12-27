import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { CartridgeBundle } from "../../src/shared/cartridge-schema.js";
import {
  handleEscapeKey,
  resolveDisclosureFocusTarget,
  resolveListRemovalFocusIndex,
} from "../../src/client/focus-management.js";
import { LiveAnnouncer } from "../../src/client/components/LiveAnnouncer.js";
import { PanelHeader } from "../../src/client/components/PanelHeader.js";
import { ScrollableRegion } from "../../src/client/components/ScrollableRegion.js";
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

  it("renders ThreadSidebar with named aside, h2 headings, and no duplicate role=status on exportStatus", () => {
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
    expect(html).toContain('<aside class="ws-col ws-sidebar" aria-label="Workspace threads">');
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
    expect(settingsHtml).toContain('aria-label="Edit moderation_enabled (current value true)"');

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
