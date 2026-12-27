import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ApiResult } from "../../src/client/api.js";
import {
  ChatPane,
  computeVisibleMessageWindow,
  DEFAULT_VISIBLE_MESSAGES,
} from "../../src/client/components/workspace/ChatPane.js";
import { DocIntelLazyPanel } from "../../src/client/components/workspace/DocIntelLazyPanel.js";
import {
  parseThreadDetail,
  type CreditsSummary,
} from "../../src/client/components/workspace/parsers.js";
import { canFinalizeGitSnapshotForThread } from "../../src/client/components/workspace/useGitSnapshot.js";
import { createCreditsRefresher } from "../../src/client/components/workspace/useThreadActions.js";
import { createWorkspacePrefetch } from "../../src/client/components/workspace/workspace-prefetch.js";
import { WorkspaceView } from "../../src/client/components/WorkspaceView.js";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("parseThreadDetail pagination and compaction parsing", () => {
  it("parses compaction summary and cursor pagination with strict runtime guards", () => {
    const parsed = parseThreadDetail({
      thread: { id: "thr_1", title: "Distributed Locks" },
      compaction: {
        id: "cmp_1",
        summary_markdown: "## Summary\n- Discussed fencing tokens",
        covered_message_count: 14,
        model_used: "sarvam-105b",
        created_at: 1_700_000_000_000,
      },
      messages: [
        { id: "m1", role: "user", contentText: "Hello", createdAt: 1_700_000_001_000 },
      ],
      pagination: {
        hasMore: true,
        nextBefore: "1700000001000:m1",
      },
    });

    expect(parsed).toEqual({
      thread: { id: "thr_1", title: "Distributed Locks" },
      compaction: {
        id: "cmp_1",
        summaryMarkdown: "## Summary\n- Discussed fencing tokens",
        coveredMessageCount: 14,
        modelUsed: "sarvam-105b",
        createdAt: 1_700_000_000_000,
      },
      messages: [
        { id: "m1", role: "user", contentText: "Hello", createdAt: 1_700_000_001_000 },
      ],
      pagination: {
        hasMore: true,
        nextBefore: "1700000001000:m1",
      },
    });

    const withoutOptional = parseThreadDetail({
      thread: { id: "thr_2", title: "Short Thread" },
      compaction: null,
      messages: [],
      pagination: { hasMore: false, nextBefore: null },
    });
    expect(withoutOptional?.compaction).toBeNull();
    expect(withoutOptional?.pagination).toEqual({ hasMore: false, nextBefore: null });

    expect(parseThreadDetail({ thread: { id: "thr_3" }, messages: [] })).toBeNull();
  });
});

describe("ChatPane compaction summary, pagination button, and >30 message windowing", () => {
  it("renders compaction summary via SafeMarkdown and gates Load earlier messages button", () => {
    const html = renderToStaticMarkup(
      createElement(ChatPane, {
        lastRequestId: null,
        activeTopicTitle: "Distributed Locks",
        activeThreadId: "thr_1",
        signedIn: true,
        messages: [
          { id: "m1", role: "user", text: "What next?", createdAtMs: 1_700_000_001_000 },
        ],
        sending: false,
        prefillRequest: null,
        onSubmitMessage: async () => true,
        compaction: {
          id: "cmp_1",
          summaryMarkdown: "**Covered fencing tokens**",
          coveredMessageCount: 10,
          modelUsed: "sarvam-105b",
          createdAt: 1_700_000_000_000,
        },
        hasMoreMessages: true,
        loadingEarlier: false,
        onLoadEarlier: async () => {},
      }),
    );

    expect(html).toContain("<strong>Covered fencing tokens</strong>");
    expect(html).toContain("10 earlier message(s)");
    expect(html).toContain("Load earlier messages");

    const loadingHtml = renderToStaticMarkup(
      createElement(ChatPane, {
        lastRequestId: null,
        activeTopicTitle: "Distributed Locks",
        activeThreadId: "thr_1",
        signedIn: true,
        messages: [],
        sending: false,
        prefillRequest: null,
        onSubmitMessage: async () => true,
        hasMoreMessages: true,
        loadingEarlier: true,
        onLoadEarlier: async () => {},
      }),
    );
    expect(loadingHtml).toContain("Loading earlier messages...");
    expect(loadingHtml).toContain("disabled");

    const noMoreHtml = renderToStaticMarkup(
      createElement(ChatPane, {
        lastRequestId: null,
        activeTopicTitle: "Short",
        activeThreadId: "thr_2",
        signedIn: true,
        messages: [],
        sending: false,
        prefillRequest: null,
        onSubmitMessage: async () => true,
        hasMoreMessages: false,
        onLoadEarlier: async () => {},
      }),
    );
    expect(noMoreHtml).not.toContain("Load earlier messages");
  });

  it("windows >30 loaded messages and computes reveal chunks cleanly", () => {
    expect(computeVisibleMessageWindow(20, DEFAULT_VISIBLE_MESSAGES)).toEqual({
      startIndex: 0,
      hiddenCount: 0,
      nextVisibleCount: 30,
    });
    expect(computeVisibleMessageWindow(45, DEFAULT_VISIBLE_MESSAGES)).toEqual({
      startIndex: 15,
      hiddenCount: 15,
      nextVisibleCount: 45,
    });

    const manyMessages = Array.from({ length: 42 }, (_, idx) => ({
      id: `m_${idx + 1}`,
      role: (idx % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      text: `Message number ${idx + 1}`,
      createdAtMs: 1_700_000_000_000 + idx * 1000,
    }));

    const html = renderToStaticMarkup(
      createElement(ChatPane, {
        lastRequestId: null,
        activeTopicTitle: "Long Chat",
        activeThreadId: "thr_long",
        signedIn: true,
        messages: manyMessages,
        sending: false,
        prefillRequest: null,
        onSubmitMessage: async () => true,
      }),
    );

    expect(html).toContain("Show earlier loaded messages (12 hidden)");
    expect(html).not.toContain("Message number 1<");
    expect(html).toContain("Message number 42");
  });
});

describe("workspace parallel prefetch, non-blocking credits, and Git thread binding", () => {
  it("starts signed-in workspace APIs in parallel, consumes each once, and cancels cleanly", () => {
    const requestedPaths: string[] = [];
    const signals: AbortSignal[] = [];

    const prefetch = createWorkspacePrefetch({
      includeThreads: true,
      threadId: "thr_42",
      readShowProvisioned: () => false,
      apiFetchImpl: (async (path: string, _parser: unknown, init?: RequestInit) => {
        requestedPaths.push(path);
        if (init?.signal !== undefined && init.signal !== null) {
          signals.push(init.signal);
        }
        return { ok: true, status: 200, envelope: null } as ApiResult<never>;
      }) as unknown as typeof import("../../src/client/api.js").apiFetch,
    });

    expect(requestedPaths).toEqual([
      "/api/threads",
      "/api/models",
      "/api/me/credits",
      "/api/me/preferences",
      "/api/threads/thr_42",
    ]);

    // Consume-once semantics prevent duplicate mount requests.
    const identity = (v: unknown) => v;
    expect(prefetch.consumeThreads(identity)).not.toBeNull();
    expect(prefetch.consumeThreads(identity)).toBeNull();
    expect(prefetch.consumeModels(identity)).not.toBeNull();
    expect(prefetch.consumeModels(identity)).toBeNull();
    expect(prefetch.consumeThreadDetail("thr_other", identity)).toBeNull();
    expect(prefetch.consumeThreadDetail("thr_42", identity)).not.toBeNull();
    expect(prefetch.consumeThreadDetail("thr_42", identity)).toBeNull();

    // Cancel aborts in-flight signals and clears remaining promises.
    prefetch.cancel();
    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(prefetch.consumeCredits(identity)).toBeNull();
    expect(prefetch.consumePreferences(identity)).toBeNull();
  });

  it("isolates credits refresh errors and ignores stale out-of-order responses", async () => {
    const first = createDeferred<ApiResult<CreditsSummary>>();
    const second = createDeferred<ApiResult<CreditsSummary>>();
    let calls = 0;
    let mounted = true;
    let latestCredits: CreditsSummary | null = null;

    const refresh = createCreditsRefresher({
      isMounted: () => mounted,
      onCredits: (next) => {
        latestCredits = next;
      },
      apiFetchImpl: (async () => {
        calls += 1;
        if (calls === 1) return first.promise;
        if (calls === 2) return second.promise;
        throw new TypeError("Network offline");
      }) as unknown as typeof import("../../src/client/api.js").apiFetch,
    });

    const p1 = refresh();
    const p2 = refresh();

    second.resolve({
      ok: true,
      status: 200,
      envelope: {
        success: true,
        statusCode: 200,
        responseCode: "OK",
        message: "ok",
        requestId: "req_2",
        timestamp: new Date().toISOString(),
        data: { percentUsed: 42, byokSaved: false },
        error: null,
      },
    });
    await p2;
    expect(latestCredits).toEqual({ percentUsed: 42, byokSaved: false });

    // Stale first response must NOT overwrite newer balance.
    first.resolve({
      ok: true,
      status: 200,
      envelope: {
        success: true,
        statusCode: 200,
        responseCode: "OK",
        message: "ok",
        requestId: "req_1",
        timestamp: new Date().toISOString(),
        data: { percentUsed: 10, byokSaved: false },
        error: null,
      },
    });
    await p1;
    expect(latestCredits).toEqual({ percentUsed: 42, byokSaved: false });

    // Network rejection must not throw or clear existing credits.
    await expect(refresh()).resolves.toBeUndefined();
    expect(latestCredits).toEqual({ percentUsed: 42, byokSaved: false });

    mounted = false;
  });

  it("verifies GitSnapshotState threadId matches activeThreadId before finalization", () => {
    const snapshot = {
      kind: "prepared" as const,
      threadId: "thr_A",
      repoName: "prismoar-thr_A-1000-abcd",
      branch: "main",
      contentSha256: "abc123",
      expiresAt: Date.now() + 60_000,
      finalizedHeadSha: null,
    };
    expect(canFinalizeGitSnapshotForThread(snapshot, "thr_A")).toBe(true);
    expect(canFinalizeGitSnapshotForThread(snapshot, "thr_B")).toBe(false);
    expect(canFinalizeGitSnapshotForThread(snapshot, null)).toBe(false);
    expect(
      canFinalizeGitSnapshotForThread(
        { kind: "unchanged", threadId: "thr_A", contentSha256: "abc" },
        "thr_A",
      ),
    ).toBe(false);
  });

  it("renders WorkspaceView immediately with activeBundle=null and supports retry card + lazy DocIntel boundary", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspaceView, {
        starters: [],
        activeBundle: null,
        onSelectBundle: () => {},
        signedIn: true,
        starterError: "Failed to fetch starter",
        startersLoading: false,
        onRetryStarters: () => {},
      }),
    );
    expect(html).toContain("Unable to load starter bundles");
    expect(html).toContain("Retry");

    const customTopicHtml = renderToStaticMarkup(
      createElement(WorkspaceView, {
        starters: [],
        activeBundle: null,
        onSelectBundle: () => {},
        signedIn: true,
        pendingTopic: "Kubernetes Scheduling",
        starterError: "Failed to fetch starter",
      }),
    );
    expect(customTopicHtml).toContain("Kubernetes Scheduling");
    expect(customTopicHtml).not.toContain("Unable to load starter bundles");

    const docIntelHtml = renderToStaticMarkup(
      createElement(DocIntelLazyPanel, {
        provider: "sarvam",
        onInsertIntoChat: () => {},
        onDismiss: () => {},
      }),
    );
    expect(docIntelHtml).toContain("Document AI (Sarvam)");
  });
});
