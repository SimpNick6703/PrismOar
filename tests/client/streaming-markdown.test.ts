import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  advanceStreamingMarkdownState,
  findConfirmedMarkdownOffset,
  type StreamingMarkdownState,
} from "../../src/client/components/markdown/streaming-blocks.js";
import { parseMarkdown } from "../../src/client/components/markdown-parser.js";
import { preloadSafeMath, SafeMarkdown } from "../../src/client/components/SafeMarkdown.js";
import { StreamingMarkdown } from "../../src/client/components/StreamingMarkdown.js";
import { ChatPane } from "../../src/client/components/workspace/ChatPane.js";
import {
  createStreamingReplyStore,
  type StreamingReplyStore,
} from "../../src/client/components/workspace/streaming-reply-store.js";
import type {
  StreamTurnHandlers,
  StreamTurnResult,
} from "../../src/client/components/workspace/turn-stream.js";
import type { StreamingReply } from "../../src/client/components/workspace/useTurnSubmission.js";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("StreamingReplyStore", () => {
  it("notifies subscribers on state changes, skips identical snapshots, and unsubscribes cleanly", () => {
    const store = createStreamingReplyStore();
    expect(store.getSnapshot()).toBeNull();

    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    // Setting null when already null is a no-op.
    store.set(null);
    expect(listener).toHaveBeenCalledTimes(0);

    const first: StreamingReply = { id: "a1", text: "Hello", createdAtMs: 100 };
    store.set(first);
    expect(store.getSnapshot()).toBe(first);
    expect(listener).toHaveBeenCalledTimes(1);

    // Setting the same object reference is a no-op.
    store.set(first);
    expect(listener).toHaveBeenCalledTimes(1);

    const second: StreamingReply = { id: "a1", text: "Hello world", createdAtMs: 100 };
    store.set(second);
    expect(store.getSnapshot()).toBe(second);
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    store.set(null);
    expect(store.getSnapshot()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

describe("StreamingMarkdown incremental block splitting and parity", () => {
  it("holds back unclosed fences, display math, active tables, and active lists until closing boundaries", () => {
    // Unclosed fenced code block
    expect(findConfirmedMarkdownOffset("Intro line\n```ts\nconst x = 1;\n")).toBe(
      "Intro line\n".length,
    );
    // Closed fenced code block with trailing newline
    const closedCode = "Intro line\n```ts\nconst x = 1;\n```\n";
    expect(findConfirmedMarkdownOffset(closedCode)).toBe(closedCode.length);

    // Unclosed $$ display math
    expect(findConfirmedMarkdownOffset("Before\n$$\nx^2 + y^2\n")).toBe("Before\n".length);
    const closedDollarMath = "Before\n$$\nx^2 + y^2\n$$\n";
    expect(findConfirmedMarkdownOffset(closedDollarMath)).toBe(closedDollarMath.length);

    // Unclosed \[ display math
    expect(findConfirmedMarkdownOffset("Before\n\\[\n\\frac{1}{2}\n")).toBe("Before\n".length);
    const closedBracketMath = "Before\n\\[\n\\frac{1}{2}\n\\]\n";
    expect(findConfirmedMarkdownOffset(closedBracketMath)).toBe(closedBracketMath.length);

    // Active table without terminating blank/non-table line
    const activeTable = "Intro\n| Col A | Col B |\n| --- | --- |\n| 1 | 2 |\n";
    expect(findConfirmedMarkdownOffset(activeTable)).toBe("Intro\n".length);
    // Table confirmed once a blank line with newline terminates it
    const closedTable = `${activeTable}\n`;
    expect(findConfirmedMarkdownOffset(closedTable)).toBe(closedTable.length);

    // Active unordered list without terminating line
    const activeUl = "Intro\n- first\n- second\n";
    expect(findConfirmedMarkdownOffset(activeUl)).toBe("Intro\n".length);
    const closedUl = `${activeUl}\n`;
    expect(findConfirmedMarkdownOffset(closedUl)).toBe(closedUl.length);

    // Active ordered list without terminating line
    const activeOl = "Intro\n1. first\n2. second\n";
    expect(findConfirmedMarkdownOffset(activeOl)).toBe("Intro\n".length);
    const closedOl = `${activeOl}\n`;
    expect(findConfirmedMarkdownOffset(closedOl)).toBe(closedOl.length);
  });

  it("outputs identical HTML markup to SafeMarkdown across rich Markdown constructs fed chunk-by-chunk", async () => {
    await preloadSafeMath();

    const richMarkdown = [
      "## Overview of **B-Trees** and *WAL*",
      "",
      "Inline math like $E = mc^2$ and `inline_code()` appear in paragraphs.",
      "",
      "### Key Properties",
      "- First bullet with **bold** and $a^2 + b^2 = c^2$",
      "- Second bullet with `code`",
      "",
      "1. Ordered step one",
      "2. Ordered step two",
      "",
      "| Metric | Value | Formula |",
      "| --- | --- | --- |",
      "| Latency | 12 ms | $\\Delta t$ |",
      "| Throughput | 900 ops/s | $N / t$ |",
      "",
      "```ts",
      "export function checkpoint(frames: number): number {",
      "  return frames * 4096;",
      "}",
      "```",
      "",
      "$$",
      "\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}",
      "$$",
      "",
      "\\[",
      "\\int_0^1 x^2 \\, dx = \\frac{1}{3}",
      "\\]",
      "",
      "Final trailing paragraph without a newline",
    ].join("\n");

    const expectedFinalHtml = renderToStaticMarkup(
      createElement(SafeMarkdown, { text: richMarkdown }),
    );

    // Feed chunk-by-chunk in awkward 11-character slices (splitting mid-token, mid-fence, mid-math, mid-table).
    let state: StreamingMarkdownState | null = null;
    for (let pos = 11; pos <= richMarkdown.length + 11; pos += 11) {
      const partial = richMarkdown.slice(0, Math.min(pos, richMarkdown.length));
      state = advanceStreamingMarkdownState(state, "reply-parity", partial);
      const combinedBlocks = [
        ...state.completedBlocks.map((entry) => entry.block),
        ...state.activeBlocks,
      ];
      expect(combinedBlocks).toEqual(parseMarkdown(partial).blocks);
    }

    const streamingFinalHtml = renderToStaticMarkup(
      createElement(StreamingMarkdown, { replyId: "reply-parity", text: richMarkdown }),
    );
    expect(streamingFinalHtml).toBe(expectedFinalHtml);
  });

  it("parses completed prefix blocks once and re-parses only the trailing active block on appended chunks", () => {
    const parsedInputs: string[] = [];
    const trackedParse = (input: string) => {
      parsedInputs.push(input);
      return parseMarkdown(input);
    };

    const prefix = [
      "## Section 1",
      "",
      "Completed paragraph with $x^2 + 1$.",
      "",
      "```ts",
      "const ok = true;",
      "```",
      "",
    ].join("\n");

    let state = advanceStreamingMarkdownState(null, "reply-1", `${prefix}Trailing start`, trackedParse);
    expect(state.completedBlocks).toHaveLength(3);
    const firstCompletedRefs = state.completedBlocks.map((entry) => entry.block);

    parsedInputs.length = 0;

    // Append 10 chunks to the trailing paragraph without closing it.
    let text = `${prefix}Trailing start`;
    for (let i = 1; i <= 10; i += 1) {
      text += ` word${i}`;
      state = advanceStreamingMarkdownState(state, "reply-1", text, trackedParse);
      expect(state.completedBlocks).toHaveLength(3);
      // Completed block object references remain identical so MemoMarkdownBlock skips re-renders.
      expect(state.completedBlocks.map((entry) => entry.block)).toEqual(firstCompletedRefs);
    }

    // Only the trailing active block was parsed on each of the 10 appended chunks; prefix was never re-parsed.
    expect(parsedInputs).toHaveLength(10);
    for (const input of parsedInputs) {
      expect(input.startsWith("Trailing start")).toBe(true);
      expect(input).not.toContain("## Section 1");
      expect(input).not.toContain("const ok = true;");
    }

    // Changing replyId resets cached completed blocks cleanly.
    const nextReplyState = advanceStreamingMarkdownState(state, "reply-2", "Fresh reply", trackedParse);
    expect(nextReplyState.replyId).toBe("reply-2");
    expect(nextReplyState.completedBlocks).toHaveLength(0);
    expect(nextReplyState.activeBlocks).toHaveLength(1);
  });
});

describe("WorkspaceView zero re-renders across SSE delta frames and aria-busy lifecycle", () => {
  it("performs 0 re-renders of WorkspaceView, WorkspaceToolbar, ThreadSidebar, and ChatPane across 15 flushed SSE delta frames after onStart", async () => {
    vi.resetModules();

    const stateSlots: unknown[] = [];
    const refSlots: Array<{ current: unknown }> = [];
    const memoSlots: Array<{ value: unknown; deps: readonly unknown[] }> = [];
    const callbackSlots: Array<{ fn: unknown; deps: readonly unknown[] }> = [];
    const effectCleanups: Array<(() => void) | void> = [];
    const effectSlots: Array<{ deps: readonly unknown[] | undefined }> = [];
    const pendingEffects: Array<() => void> = [];
    let stateIdx = 0;
    let refIdx = 0;
    let memoIdx = 0;
    let callbackIdx = 0;
    let effectIdx = 0;
    let workspaceRenderRequested = false;

    vi.doMock("react", async () => {
      const actual = await vi.importActual<typeof import("react")>("react");
      return {
        ...actual,
        useState: <T,>(initial: T | (() => T)) => {
          const idx = stateIdx++;
          if (!(idx in stateSlots)) {
            stateSlots[idx] = typeof initial === "function" ? (initial as () => T)() : initial;
          }
          const setState = (next: T | ((prev: T) => T)) => {
            const prev = stateSlots[idx] as T;
            const resolved = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
            if (!Object.is(prev, resolved)) {
              stateSlots[idx] = resolved;
              workspaceRenderRequested = true;
            }
          };
          return [stateSlots[idx] as T, setState] as const;
        },
        useRef: <T,>(initial: T) => {
          const idx = refIdx++;
          if (refSlots[idx] === undefined) {
            refSlots[idx] = { current: initial };
          }
          return refSlots[idx] as { current: T };
        },
        useMemo: <T,>(factory: () => T, deps: readonly unknown[]): T => {
          const idx = memoIdx++;
          const prev = memoSlots[idx];
          if (
            prev !== undefined &&
            prev.deps.length === deps.length &&
            prev.deps.every((d, i) => Object.is(d, deps[i]))
          ) {
            return prev.value as T;
          }
          const val = factory();
          memoSlots[idx] = { value: val, deps: [...deps] };
          return val;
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
        useEffect: (effect: () => (() => void) | void, deps?: readonly unknown[]) => {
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
              effectCleanups[idx]?.();
              effectCleanups[idx] = effect();
              effectSlots[idx] = { deps: deps ? [...deps] : undefined };
            });
          }
        },
      };
    });

    const streamCalls: Array<{
      readonly handlers: StreamTurnHandlers;
      readonly deferred: ReturnType<typeof createDeferred<StreamTurnResult>>;
    }> = [];

    vi.doMock("../../src/client/components/workspace/turn-stream.js", () => ({
      streamWorkspaceTurn: async (
        _threadId: string,
        _payload: unknown,
        handlers: StreamTurnHandlers,
      ) => {
        const deferred = createDeferred<StreamTurnResult>();
        streamCalls.push({ handlers, deferred });
        return deferred.promise;
      },
    }));

    vi.doMock("../../src/client/api.js", () => ({
      apiFetch: async () => ({
        ok: true,
        status: 200,
        envelope: {
          ok: true,
          requestId: "req-create",
          data: {
            id: "thr_live",
            title: "Live Thread",
            mode: "guided_chat",
            starterId: null,
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000,
          },
        },
      }),
    }));

    vi.doMock("../../src/client/components/workspace/useWorkspaceBootstrap.js", async () => {
      const actual = await vi.importActual<
        typeof import("../../src/client/components/workspace/useWorkspaceBootstrap.js")
      >("../../src/client/components/workspace/useWorkspaceBootstrap.js");
      return {
        ...actual,
        useWorkspaceBootstrap: () => ({
          models: [{ id: "sarvam-105b", contextLength: 128000 }],
          selectedModel: "sarvam-105b",
          setSelectedModel: () => {},
          credits: null,
          setCredits: () => {},
          docIntelProvider: "auto",
        }),
      };
    });

    vi.doMock("../../src/client/components/workspace/useGitSnapshot.js", () => ({
      useGitSnapshot: () => ({
        preparingGitSnapshot: false,
        gitSnapshot: null,
        finalizingGitHead: false,
        gitFinalizeError: null,
        clearGitSnapshot: () => {},
        handlePrepareGitSnapshot: async () => {},
        handleFinalizeGitHead: async () => {},
      }),
    }));

    const renderCounts = {
      workspaceView: 0,
      workspaceToolbar: 0,
      threadSidebar: 0,
      chatPane: 0,
    };

    try {
      const { WorkspaceView } = await import("../../src/client/components/WorkspaceView.js");
      const { WorkspaceToolbar } = await import(
        "../../src/client/components/workspace/WorkspaceToolbar.js"
      );
      const { ThreadSidebar } = await import(
        "../../src/client/components/workspace/ThreadSidebar.js"
      );
      const { ChatPane: FreshChatPane } = await import(
        "../../src/client/components/workspace/ChatPane.js"
      );

      const findEl = (
        node: unknown,
        match: (el: { type?: unknown; props?: Record<string, unknown> }) => boolean,
      ): { type?: unknown; props?: Record<string, unknown> } | null => {
        if (node === null || node === undefined || typeof node !== "object") return null;
        if (Array.isArray(node)) {
          for (const child of node) {
            const found = findEl(child, match);
            if (found !== null) return found;
          }
          return null;
        }
        const el = node as { type?: unknown; props?: Record<string, unknown> };
        if (match(el)) return el;
        if (el.props !== undefined && "children" in el.props) {
          return findEl(el.props.children, match);
        }
        return null;
      };

      let lastTree: unknown = null;
      const commitWorkspaceRender = () => {
        workspaceRenderRequested = false;
        stateIdx = 0;
        refIdx = 0;
        memoIdx = 0;
        callbackIdx = 0;
        effectIdx = 0;
        pendingEffects.length = 0;

        renderCounts.workspaceView += 1;
        lastTree = WorkspaceView({
          starters: [],
          activeBundle: null,
          onSelectBundle: () => {},
          signedIn: true,
        });
        if (findEl(lastTree, (el) => el.type === WorkspaceToolbar) !== null) {
          renderCounts.workspaceToolbar += 1;
        }
        if (findEl(lastTree, (el) => el.type === ThreadSidebar) !== null) {
          renderCounts.threadSidebar += 1;
        }
        if (findEl(lastTree, (el) => el.type === FreshChatPane) !== null) {
          renderCounts.chatPane += 1;
        }
        while (pendingEffects.length > 0) {
          pendingEffects.shift()?.();
        }
      };

      const flushPendingWorkspaceRenders = () => {
        while (workspaceRenderRequested) {
          commitWorkspaceRender();
        }
      };

      commitWorkspaceRender();
      const chatEl0 = findEl(lastTree, (el) => el.type === FreshChatPane);
      expect(chatEl0).not.toBeNull();
      const onSubmitMessage = chatEl0?.props?.onSubmitMessage as (text: string) => Promise<boolean>;
      const store = chatEl0?.props?.streamingReplyStore as StreamingReplyStore;
      expect(store).toBeDefined();

      // Track subscriber notifications directly (mirrors StreamingReplySubscriber).
      const subscriberSnapshots: Array<StreamingReply | null> = [];
      const unsubscribe = store.subscribe(() => {
        subscriberSnapshots.push(store.getSnapshot());
      });

      const submitPromise = onSubmitMessage("Explain incremental rendering");
      await vi.waitFor(() => {
        expect(streamCalls.length).toBe(1);
      });
      flushPendingWorkspaceRenders();

      // Trigger onStart lifecycle transition.
      streamCalls[0]!.handlers.onStart?.({
        requestId: "req-stream-1",
        threadId: "thr_live",
        userMessageId: "u-srv-1",
        assistantMessageId: "a-srv-1",
        model: "sarvam-105b",
      });
      flushPendingWorkspaceRenders();

      const countsAfterStart = { ...renderCounts };
      expect(store.getSnapshot()?.id).toBe("a-srv-1");

      // Emit 15 SSE delta frames (synchronous fallback in Node when rAF is absent).
      for (let frame = 1; frame <= 15; frame += 1) {
        streamCalls[0]!.handlers.onDelta(`Frame ${frame} content.\n`);
        flushPendingWorkspaceRenders();
      }

      // WorkspaceView, WorkspaceToolbar, ThreadSidebar, and ChatPane must have 0 re-renders across all 15 frames.
      expect(renderCounts).toEqual(countsAfterStart);
      expect(store.getSnapshot()?.text).toContain("Frame 15 content.");
      expect(subscriberSnapshots.length).toBeGreaterThanOrEqual(15);

      // Resolve stream and verify store resets to null immediately.
      streamCalls[0]!.deferred.resolve({
        kind: "completed",
        requestId: "req-stream-1",
        data: {
          title: "Live Thread",
          assistantMessage: {
            id: "a-srv-1",
            contentText: store.getSnapshot()?.text ?? "",
            createdAt: 1_700_000_001_000,
          },
        },
      });
      expect(await submitPromise).toBe(true);
      flushPendingWorkspaceRenders();

      expect(store.getSnapshot()).toBeNull();

      // Unmount cleanup also guarantees store stays null.
      for (const cleanup of effectCleanups) {
        cleanup?.();
      }
      expect(store.getSnapshot()).toBeNull();
      unsubscribe();
    } finally {
      vi.doUnmock("react");
      vi.doUnmock("../../src/client/components/workspace/turn-stream.js");
      vi.doUnmock("../../src/client/api.js");
      vi.doUnmock("../../src/client/components/workspace/useWorkspaceBootstrap.js");
      vi.doUnmock("../../src/client/components/workspace/useGitSnapshot.js");
      vi.resetModules();
    }
  });

  it("maintains ScrollableRegion aria-busy=true during active streaming and resets to false on completion, abort, or error", () => {
    const ts = 1_700_000_000_000;
    const store = createStreamingReplyStore({
      id: "a-busy",
      text: "## Streaming heading\n\nActive paragraph",
      createdAtMs: ts,
    });

    const activeHtml = renderToStaticMarkup(
      createElement(ChatPane, {
        lastRequestId: "req-busy",
        activeTopicTitle: "WAL",
        signedIn: true,
        messages: [{ id: "u-1", role: "user", text: "Hi", createdAtMs: ts }],
        sending: true,
        streamingReplyStore: store,
        streamingMessageId: "a-busy",
        streamStatusMessage: "Assistant is responding",
        prefillRequest: null,
        onSubmitMessage: async () => true,
      }),
    );
    expect(activeHtml).toContain('role="log"');
    expect(activeHtml).toContain('aria-busy="true"');
    expect(activeHtml).toContain('<h3 class="md-heading">Streaming heading</h3>');
    expect(activeHtml).toContain("Assistant is responding");

    // Completion / abort / error clears store, streamingMessageId, and sending.
    store.set(null);
    for (const status of [
      "Assistant response complete",
      null, // abort
      "Assistant response failed",
    ]) {
      const idleHtml = renderToStaticMarkup(
        createElement(ChatPane, {
          lastRequestId: "req-busy",
          activeTopicTitle: "WAL",
          signedIn: true,
          messages: [{ id: "u-1", role: "user", text: "Hi", createdAtMs: ts }],
          sending: false,
          streamingReplyStore: store,
          streamingMessageId: null,
          streamStatusMessage: status,
          prefillRequest: null,
          onSubmitMessage: async () => true,
        }),
      );
      expect(idleHtml).toContain('role="log"');
      expect(idleHtml).not.toContain('aria-busy="true"');
      expect(idleHtml).not.toContain("Streaming heading");
    }
  });
});
