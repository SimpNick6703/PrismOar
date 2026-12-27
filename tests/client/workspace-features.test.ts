import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChatPane } from "../../src/client/components/workspace/ChatPane.js";
import {
  buildThreadExportFiles,
  parseGitExportHeadResult,
  parseGitExportPrepareResult,
} from "../../src/client/components/workspace/git-export.js";
import { GitSnapshotPanel } from "../../src/client/components/workspace/GitSnapshotPanel.js";
import {
  normalizeThreadImportPayload,
  parseThreadImportResult,
  parseThreadUpdatedResult,
} from "../../src/client/components/workspace/parsers.js";
import { ThreadSidebar } from "../../src/client/components/workspace/ThreadSidebar.js";
import { stripMarkdownForTts } from "../../src/client/components/workspace/useTtsPlayer.js";
import { WorkspaceToolbar } from "../../src/client/components/workspace/WorkspaceToolbar.js";
import { buildLearningMap } from "../../src/shared/learning-map.js";
import { validateExportFiles } from "../../src/worker/git-export-guard.js";

describe("thread rename and JSON import parsers", () => {
  it("validates thread update payloads with optional sanitized title", () => {
    expect(parseThreadUpdatedResult({ id: "thr_1", updated: true, title: "SQLite WAL tuning" })).toEqual({
      id: "thr_1",
      updated: true,
      title: "SQLite WAL tuning",
    });
    expect(parseThreadUpdatedResult({ id: "thr_1", updated: true })).toEqual({
      id: "thr_1",
      updated: true,
    });
    expect(parseThreadUpdatedResult({ id: "thr_1", updated: "yes" })).toBeNull();
  });

  it("validates thread import responses", () => {
    expect(parseThreadImportResult({ id: "thr_imp_1", deduplicated: false })).toEqual({
      id: "thr_imp_1",
      deduplicated: false,
    });
    expect(parseThreadImportResult({ id: "thr_imp_1", deduplicated: true })).toEqual({
      id: "thr_imp_1",
      deduplicated: true,
    });
    expect(parseThreadImportResult({ id: "thr_imp_1" })).toBeNull();
  });

  it("normalizes PrismOar Export JSON and API import JSON while rejecting invalid files", () => {
    const exportedFormat = normalizeThreadImportPayload(
      JSON.stringify({
        topic: "DNS TTL Debugging",
        mode: "diagnose",
        messages: [
          { role: "user", text: "Why are 502s spiking?" },
          { role: "assistant", text: "Check stale DNS cache TTLs." },
          { role: "system", text: "Preview notice" },
        ],
      }),
    );
    expect(exportedFormat.ok).toBe(true);
    if (exportedFormat.ok) {
      const parsed = JSON.parse(exportedFormat.payloadJson) as {
        title: string;
        mode: string;
        messages: Array<{ role: string; contentText: string }>;
      };
      expect(parsed.title).toBe("DNS TTL Debugging");
      expect(parsed.mode).toBe("diagnose");
      expect(parsed.messages).toEqual([
        { role: "user", contentText: "Why are 502s spiking?" },
        { role: "assistant", contentText: "Check stale DNS cache TTLs." },
      ]);
    }

    const apiFormat = normalizeThreadImportPayload(
      JSON.stringify({
        title: "OAuth PKCE",
        mode: "quest",
        messages: [{ role: "user", contentText: "Walk me through state checks." }],
      }),
    );
    expect(apiFormat.ok).toBe(true);

    expect(normalizeThreadImportPayload("not-json").ok).toBe(false);
    expect(normalizeThreadImportPayload(JSON.stringify({ title: "Empty", messages: [] })).ok).toBe(
      false,
    );
    const oversized = "a".repeat(512_001);
    expect(normalizeThreadImportPayload(oversized).ok).toBe(false);
    const tooMany = Array.from({ length: 201 }, (_, i) => ({
      role: "user",
      contentText: `msg ${i}`,
    }));
    expect(
      normalizeThreadImportPayload(JSON.stringify({ title: "Big", messages: tooMany })).ok,
    ).toBe(false);
  });
});

describe("git export file builder and parsers", () => {
  it("builds valid text-only files passing Worker validateExportFiles even with null bytes and long transcripts", () => {
    const messages = [
      { id: "m1", role: "user" as const, text: "Hello\0world", createdAtMs: 1_700_000_000_000 },
      {
        id: "m2",
        role: "assistant" as const,
        text: Array.from({ length: 650 }, (_, i) => `Line ${i + 1}: details`).join("\n"),
        createdAtMs: 1_700_000_005_000,
      },
    ];
    const map = buildLearningMap(
      "Systems Design",
      messages.map((m) => ({ role: m.role, text: m.text })),
    );
    const files = buildThreadExportFiles({
      topicTitle: "Systems Design",
      mode: "guided_chat",
      messages,
      learningMap: map,
    });

    expect(files.some((f) => f.path === "README.md")).toBe(true);
    expect(files.some((f) => f.path === "learning-map.json")).toBe(true);
    expect(files.every((f) => !f.path.startsWith(".") && !f.path.includes(".git"))).toBe(true);
    expect(files.every((f) => !f.content.includes("\0"))).toBe(true);
    expect(validateExportFiles(files)).toEqual({ ok: true });
  });

  it("validates prepare and head finalization payloads", () => {
    expect(
      parseGitExportPrepareResult({ changed: false, contentSha256: "abc123" }),
    ).toEqual({ changed: false, contentSha256: "abc123" });
    expect(
      parseGitExportPrepareResult({
        changed: true,
        repoName: "prismoar-thr_1-1000-deadbeef",
        branch: "main",
        contentSha256: "abc123",
        expiresAt: 1_700_086_400_000,
      }),
    ).toEqual({
      changed: true,
      repoName: "prismoar-thr_1-1000-deadbeef",
      branch: "main",
      contentSha256: "abc123",
      expiresAt: 1_700_086_400_000,
    });
    expect(parseGitExportPrepareResult({ changed: true, repoName: "only-name" })).toBeNull();

    expect(
      parseGitExportHeadResult({
        repoName: "prismoar-thr_1-1000-deadbeef",
        headSha: "abcdef1234",
        status: "active",
      }),
    ).toEqual({
      repoName: "prismoar-thr_1-1000-deadbeef",
      headSha: "abcdef1234",
      status: "active",
    });
    expect(parseGitExportHeadResult({ repoName: "x", headSha: "y" })).toBeNull();
  });
});

describe("stripMarkdownForTts", () => {
  it("strips Markdown, tables, LaTeX, and summarizes long replies by intro + headings", () => {
    const shortClean = stripMarkdownForTts(
      "## Step One\nUse **bold** and `code` with [docs](https://example.com) and $x^2$.\n```ts\nconst x = 1;\n```",
    );
    expect(shortClean).not.toContain("**");
    expect(shortClean).not.toContain("`");
    expect(shortClean).not.toContain("$x^2$");
    expect(shortClean).not.toContain("https://example.com");
    expect(shortClean).toContain("Step One");
    expect(shortClean).toContain("docs");

    const longDoc = [
      "Here is a concise guide to damage scaling in combat.",
      "",
      "## 1. Core Formula",
      "| Stat | Value |",
      "| --- | --- |",
      "| Crit | 150% |",
      "$$\\text{DMG} = \\alpha \\times \\beta$$",
      "Detailed explanation ".repeat(35),
      "",
      "## 2. Bonuses",
      "More details here.",
    ].join("\n");

    const summary = stripMarkdownForTts(longDoc, "summary");
    expect(summary).toContain("Sections covered: Core Formula. Bonuses.");
    expect(summary).not.toContain("|");
    expect(summary).not.toContain("DMG");
    expect(summary.length).toBeLessThanOrEqual(520);

    const headingsOnly = stripMarkdownForTts(longDoc, "headings");
    expect(headingsOnly).toBe("Sections: Core Formula. Bonuses.");

    const longFull = stripMarkdownForTts("word ".repeat(600), "full");
    expect(longFull.length).toBeLessThanOrEqual(2000);
  });
});

describe("workspace SSR controls and zero inline styles", () => {
  it("renders rename button in ThreadSidebar only for signed-in users with an active thread", () => {
    const signedInHtml = renderToStaticMarkup(
      createElement(ThreadSidebar, {
        signedIn: true,
        threads: [{ id: "thr_1", title: "Caching", mode: "guided_chat", lastActivityAt: 1_700_000_000_000 }],
        activeThreadId: "thr_1",
        starters: [],
        activeTopicTitle: "Caching",
        searchNote: null,
        exportStatus: null,
        renaming: false,
        renameError: null,
        onNewThread: async () => {},
        onOpenThread: async () => {},
        onRenameThread: async () => true,
        onSwitchStarter: () => {},
        onSearchTranscript: async () => {},
      }),
    );
    expect(signedInHtml).toContain("Rename");
    expect(signedInHtml).not.toContain("style=");

    const guestHtml = renderToStaticMarkup(
      createElement(ThreadSidebar, {
        signedIn: false,
        threads: [],
        activeThreadId: null,
        starters: [],
        activeTopicTitle: "Caching",
        searchNote: null,
        exportStatus: null,
        renaming: false,
        renameError: null,
        onNewThread: async () => {},
        onOpenThread: async () => {},
        onRenameThread: async () => true,
        onSwitchStarter: () => {},
        onSearchTranscript: async () => {},
      }),
    );
    expect(guestHtml).not.toContain("Rename");
  });

  it("renders Import JSON picker and Git Snapshot action in WorkspaceToolbar for signed-in users", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspaceToolbar, {
        leftCollapsed: false,
        onToggleLeft: () => {},
        orientation: "LR",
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
        onImportJsonFile: async () => {},
        onPrepareGitSnapshot: async () => {},
        onExportJson: () => {},
        workspaceError: null,
        onDismissError: () => {},
      }),
    );
    expect(html).toContain("Import JSON");
    expect(html).toContain('accept=".json,application/json"');
    expect(html).toContain("Git Snapshot");
    expect(html).not.toContain("style=");
  });

  it("renders GitSnapshotPanel prepared, no-change, and rate-limit states cleanly", () => {
    const preparedHtml = renderToStaticMarkup(
      createElement(GitSnapshotPanel, {
        state: {
          kind: "prepared",
          threadId: "thr_1",
          repoName: "prismoar-thr_1-1000-abcd1234",
          branch: "main",
          contentSha256: "0123456789abcdef0123456789abcdef",
          expiresAt: 1_700_086_400_000,
          finalizedHeadSha: null,
          remoteUrl: "https://git.artifacts.cloudflare.net/default/prismoar-thr_1.git",
          cloneToken: "tok_test_123?expires=1700086400",
        },
        finalizing: false,
        finalizeError: null,
        onFinalizeHead: async () => true,
        onDismiss: () => {},
      }),
    );
    expect(preparedHtml).toContain("prismoar-thr_1-1000-abcd1234");
    expect(preparedHtml).toContain("main");
    expect(preparedHtml).toContain("0123456789abcdef");
    expect(preparedHtml).toContain("https://git.artifacts.cloudflare.net/default/prismoar-thr_1.git");
    expect(preparedHtml).toContain("Copy git clone");
    expect(preparedHtml).toContain("Finalize");
    expect(preparedHtml).not.toContain("style=");

    const unchangedHtml = renderToStaticMarkup(
      createElement(GitSnapshotPanel, {
        state: { kind: "unchanged", threadId: "thr_1", contentSha256: "abcdef0123456789" },
        finalizing: false,
        finalizeError: null,
        onFinalizeHead: async () => true,
        onDismiss: () => {},
      }),
    );
    expect(unchangedHtml).toContain("NO_CHANGES_TO_EXPORT");

    const limitedHtml = renderToStaticMarkup(
      createElement(GitSnapshotPanel, {
        state: {
          kind: "error",
          threadId: "thr_1",
          responseCode: "EXPORT_RATE_LIMITED",
          message: "Daily Git export limit reached.",
        },
        finalizing: false,
        finalizeError: null,
        onFinalizeHead: async () => true,
        onDismiss: () => {},
      }),
    );
    expect(limitedHtml).toContain("5-per-24h");
    expect(limitedHtml).not.toContain("style=");
  });

  it("renders Listen button only on assistant messages when signed in", () => {
    const html = renderToStaticMarkup(
      createElement(ChatPane, {
        lastRequestId: null,
        activeTopicTitle: "Caching",
        signedIn: true,
        messages: [
          { id: "u1", role: "user", text: "Explain LRU", createdAtMs: 1_700_000_000_000 },
          { id: "a1", role: "assistant", text: "Least Recently Used evicts oldest.", createdAtMs: 1_700_000_001_000 },
        ],
        sending: false,
        prefillRequest: null,
        onSubmitMessage: async () => true,
      }),
    );
    const listenMatches = html.match(/>Listen</g) ?? [];
    expect(listenMatches).toHaveLength(1);
    expect(html).not.toContain("style=");
  });
});
