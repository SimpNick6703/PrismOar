import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ChatComposer } from "../../src/client/components/workspace/ChatComposer.js";
import { ChatPane, StreamingReplyBubble, StreamingReplySubscriber } from "../../src/client/components/workspace/ChatPane.js";
import { LearningMapCanvas } from "../../src/client/components/workspace/LearningMapCanvas.js";
import { LearningMapSvgContent } from "../../src/client/components/workspace/LearningMapSvgContent.js";
import { MessageList } from "../../src/client/components/workspace/MessageList.js";
import type { TurnResponseData } from "../../src/client/components/workspace/parsers.js";
import type {
  StreamTurnHandlers,
  StreamTurnResult,
} from "../../src/client/components/workspace/turn-stream.js";
import {
  createStreamingReplyStore,
  createTurnSubmissionController,
  type StreamingReply,
  type StreamingReplyStore,
  type TurnSubmissionControllerDeps,
} from "../../src/client/components/workspace/useTurnSubmission.js";
import type { WorkspaceMessage } from "../../src/client/workspace-state.js";
import { formatLocalDateTime } from "../../src/shared/format-time.js";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface MockFrameQueue {
  readonly requestFrame: (cb: () => void) => number;
  readonly cancelFrame: (id: number) => void;
  readonly flushNext: () => boolean;
  readonly pendingCount: () => number;
  readonly scheduledIds: readonly number[];
  readonly cancelledIds: readonly number[];
}

function createMockFrameQueue(): MockFrameQueue {
  let nextId = 1;
  const callbacks = new Map<number, () => void>();
  const scheduledIds: number[] = [];
  const cancelledIds: number[] = [];

  return {
    requestFrame(cb: () => void): number {
      const id = nextId++;
      callbacks.set(id, cb);
      scheduledIds.push(id);
      return id;
    },
    cancelFrame(id: number): void {
      if (callbacks.delete(id)) {
        cancelledIds.push(id);
      }
    },
    flushNext(): boolean {
      const first = callbacks.entries().next();
      if (first.done) {
        return false;
      }
      const [id, cb] = first.value;
      callbacks.delete(id);
      cb();
      return true;
    },
    pendingCount: () => callbacks.size,
    scheduledIds,
    cancelledIds,
  };
}

interface StreamInvocation {
  readonly handlers: StreamTurnHandlers;
  readonly signal: AbortSignal | undefined;
  readonly deferred: ReturnType<typeof createDeferred<StreamTurnResult>>;
}

function createStreamingHarness(options?: {
  readonly useRaf?: boolean;
  readonly initialThreadId?: string | null;
}) {
  const frameQueue = options?.useRaf === false ? null : createMockFrameQueue();
  let mounted = true;
  const activeThreadIdRef: { current: string | null } = {
    current: options?.initialThreadId ?? "thr_1",
  };
  let messages: readonly WorkspaceMessage[] = [];
  let setMessagesCalls = 0;
  let streamingReply: StreamingReply | null = null;
  let setStreamingReplyCalls = 0;
  let streamingMessageId: string | null = null;
  let streamStatusMessage: string | null = null;
  let workspaceError: string | null = null;
  let lastRequestId: string | null = null;
  let stateWritesAfterUnmount = 0;
  let clock = 1_700_000_000_000;
  const streamCalls: StreamInvocation[] = [];

  const trackWrite = (): void => {
    if (!mounted) {
      stateWritesAfterUnmount += 1;
    }
  };

  const deps: TurnSubmissionControllerDeps = {
    isMounted: () => mounted,
    getSignedIn: () => true,
    getActiveBundle: () => null,
    activeThreadIdRef,
    getActiveTopicTitle: () => "SQLite WAL",
    getLearningMap: () => ({
      topic: "SQLite WAL",
      nodes: [
        { id: "node-start", kind: "start", label: "Start", status: "active", depth: 0, lane: 0 },
      ],
      edges: [],
    }),
    getModels: () => [{ id: "sarvam-105b", contextLength: 128000 }],
    getSelectedModel: () => "sarvam-105b",
    getSelectedNodeId: () => "node-start",
    setThreads: () => {
      trackWrite();
    },
    setActiveThreadId: (next) => {
      trackWrite();
      activeThreadIdRef.current = next;
    },
    setActiveTopicTitle: () => {
      trackWrite();
    },
    setMessages: (updater) => {
      trackWrite();
      setMessagesCalls += 1;
      messages = typeof updater === "function" ? updater(messages) : updater;
    },
    setLastRequestId: (next) => {
      trackWrite();
      lastRequestId = next;
    },
    setExportStatus: () => {
      trackWrite();
    },
    setWorkspaceError: (next) => {
      trackWrite();
      workspaceError = next;
    },
    setStreamingReply: (next) => {
      trackWrite();
      setStreamingReplyCalls += 1;
      streamingReply = next;
    },
    setStreamingMessageId: (next) => {
      trackWrite();
      streamingMessageId = next;
    },
    setStreamStatusMessage: (next) => {
      trackWrite();
      streamStatusMessage = next;
    },
    onSendingThreadIdsChange: () => {
      trackWrite();
    },
    onRefreshCredits: () => {},
    now: () => {
      clock += 10;
      return clock;
    },
    ...(frameQueue !== null
      ? {
          requestFrame: frameQueue.requestFrame,
          cancelFrame: frameQueue.cancelFrame,
        }
      : {}),
    streamTurnImpl: async (_threadId, _payload, handlers, _fetchImpl, signal) => {
      const deferred = createDeferred<StreamTurnResult>();
      streamCalls.push({ handlers, signal, deferred });
      if (signal !== undefined) {
        if (signal.aborted) {
          deferred.resolve({ kind: "aborted", requestId: null });
        } else {
          signal.addEventListener(
            "abort",
            () => {
              deferred.resolve({ kind: "aborted", requestId: null });
            },
            { once: true },
          );
        }
      }
      return deferred.promise;
    },
  };

  const controller = createTurnSubmissionController(deps);

  return {
    controller,
    frameQueue,
    streamCalls,
    activeThreadIdRef,
    setMounted: (next: boolean) => {
      mounted = next;
    },
    getState: () => ({
      messages,
      setMessagesCalls,
      streamingReply,
      setStreamingReplyCalls,
      streamingMessageId,
      streamStatusMessage,
      workspaceError,
      lastRequestId,
      stateWritesAfterUnmount,
    }),
  };
}

function makeDoneData(overrides?: Partial<TurnResponseData>): TurnResponseData {
  return {
    title: "SQLite WAL",
    assistantMessage: {
      id: "srv_a1",
      contentText: "WAL appends frames sequentially.",
      createdAt: 1_700_000_005_000,
    },
    ...overrides,
  };
}

describe("streamingReply requestAnimationFrame coalescing and isolation", () => {
  it("coalesces bursts of onDelta tokens into one streamingReply update per animation frame with zero messages mutations during streaming", async () => {
    const h = createStreamingHarness({ useRaf: true });
    const submitPromise = h.controller.submitMessage("Explain WAL checkpoints");

    await vi.waitFor(() => {
      expect(h.streamCalls.length).toBe(1);
    });
    const call = h.streamCalls[0]!;

    // 1 optimistic user append.
    expect(h.getState().setMessagesCalls).toBe(1);

    call.handlers.onStart?.({
      requestId: "req_raf_1",
      threadId: "thr_1",
      userMessageId: "srv_u1",
      assistantMessageId: "srv_a1",
      model: "sarvam-105b",
    });

    // onStart reconciles userMessageId once and initializes empty streamingReply immediately.
    expect(h.getState().setMessagesCalls).toBe(2);
    expect(h.getState().streamingReply).toEqual({
      id: "srv_a1",
      text: "",
      createdAtMs: expect.any(Number),
    });
    const messagesRefBeforeDeltas = h.getState().messages;
    const replyCallsAfterStart = h.getState().setStreamingReplyCalls;

    // Emit 200 tokens within a single animation frame.
    for (let i = 0; i < 200; i += 1) {
      call.handlers.onDelta(`tok${i} `);
    }

    // Only one rAF was scheduled, streamingReply has not flushed yet, and messages never changed.
    expect(h.frameQueue?.pendingCount()).toBe(1);
    expect(h.frameQueue?.scheduledIds.length).toBe(1);
    expect(h.getState().setStreamingReplyCalls).toBe(replyCallsAfterStart);
    expect(h.getState().setMessagesCalls).toBe(2);
    expect(h.getState().messages).toBe(messagesRefBeforeDeltas);

    // Flush frame 1 -> single state update with all 200 tokens coalesced.
    expect(h.frameQueue?.flushNext()).toBe(true);
    expect(h.getState().setStreamingReplyCalls).toBe(replyCallsAfterStart + 1);
    expect(h.getState().streamingReply?.text).toContain("tok0 ");
    expect(h.getState().streamingReply?.text).toContain("tok199 ");
    expect(h.getState().messages).toBe(messagesRefBeforeDeltas);

    // Emit another 600 tokens in frame 2, then resolve done BEFORE frame 2 fires.
    for (let i = 200; i < 800; i += 1) {
      call.handlers.onDelta(`tok${i} `);
    }
    expect(h.frameQueue?.pendingCount()).toBe(1);
    expect(h.getState().setMessagesCalls).toBe(2);

    call.deferred.resolve({
      kind: "completed",
      requestId: "req_raf_1",
      data: makeDoneData({
        decision: { model: "sarvam-prism", route: "detour", confidence: 0.92, offTopicProb: 0.88 },
      }),
    });
    expect(await submitPromise).toBe(true);

    // Pending frame 2 was cancelled on done, streamingReply cleared, and messages committed ONCE.
    expect(h.frameQueue?.pendingCount()).toBe(0);
    expect(h.frameQueue?.cancelledIds.length).toBe(1);
    expect(h.getState().streamingReply).toBeNull();
    expect(h.getState().setMessagesCalls).toBe(3);
    expect(h.getState().messages).toHaveLength(2);
    expect(h.getState().messages[0]?.offTopic).toBe(true);
    expect(h.getState().messages[1]?.text).toBe("WAL appends frames sequentially.");
    expect(h.getState().messages[1]?.prismDecision?.route).toBe("detour");
  });

  it("falls back to synchronous streamingReply flushes when requestAnimationFrame is unavailable", async () => {
    const h = createStreamingHarness({ useRaf: false });
    const submitPromise = h.controller.submitMessage("Sync fallback test");

    await vi.waitFor(() => {
      expect(h.streamCalls.length).toBe(1);
    });
    const call = h.streamCalls[0]!;
    call.handlers.onStart?.({
      requestId: "req_sync",
      threadId: "thr_1",
      userMessageId: "srv_u_sync",
      assistantMessageId: "srv_a_sync",
      model: "sarvam-105b",
    });

    const messagesBeforeDeltas = h.getState().messages;
    call.handlers.onDelta("Hello ");
    expect(h.getState().streamingReply?.text).toBe("Hello ");
    call.handlers.onDelta("world");
    expect(h.getState().streamingReply?.text).toBe("Hello world");
    expect(h.getState().messages).toBe(messagesBeforeDeltas);

    call.deferred.resolve({
      kind: "completed",
      requestId: "req_sync",
      data: makeDoneData({
        assistantMessage: { id: "srv_a_sync", contentText: "Hello world", createdAt: 100 },
      }),
    });
    expect(await submitPromise).toBe(true);
    expect(h.getState().streamingReply).toBeNull();
  });

  it("cancels pending frames, clears streamingReply, and rolls back user message on stream error and thrown exceptions", async () => {
    // 1. Stream error result
    const hErr = createStreamingHarness({ useRaf: true });
    const pErr = hErr.controller.submitMessage("Will error");
    await vi.waitFor(() => {
      expect(hErr.streamCalls.length).toBe(1);
    });
    hErr.streamCalls[0]!.handlers.onStart?.({
      requestId: "req_err",
      threadId: "thr_1",
      userMessageId: "srv_u_err",
      assistantMessageId: "srv_a_err",
      model: "sarvam-105b",
    });
    hErr.streamCalls[0]!.handlers.onDelta("partial draft");
    expect(hErr.frameQueue?.pendingCount()).toBe(1);

    hErr.streamCalls[0]!.deferred.resolve({
      kind: "error",
      status: 500,
      requestId: "req_err",
      message: "Stream failed.",
    });
    expect(await pErr).toBe(false);
    expect(hErr.frameQueue?.pendingCount()).toBe(0);
    expect(hErr.frameQueue?.cancelledIds.length).toBe(1);
    expect(hErr.getState().streamingReply).toBeNull();
    expect(hErr.getState().messages).toEqual([]);
    expect(hErr.getState().workspaceError).toBe("Stream failed.");

    // 2. Thrown network exception
    const hThrow = createStreamingHarness({ useRaf: true });
    const pThrow = hThrow.controller.submitMessage("Will throw");
    await vi.waitFor(() => {
      expect(hThrow.streamCalls.length).toBe(1);
    });
    hThrow.streamCalls[0]!.handlers.onStart?.({
      requestId: "req_throw",
      threadId: "thr_1",
      userMessageId: "srv_u_throw",
      assistantMessageId: "srv_a_throw",
      model: "sarvam-105b",
    });
    hThrow.streamCalls[0]!.handlers.onDelta("partial before throw");
    expect(hThrow.frameQueue?.pendingCount()).toBe(1);

    hThrow.streamCalls[0]!.deferred.reject(new Error("Connection reset"));
    expect(await pThrow).toBe(false);
    expect(hThrow.frameQueue?.pendingCount()).toBe(0);
    expect(hThrow.frameQueue?.cancelledIds.length).toBe(1);
    expect(hThrow.getState().streamingReply).toBeNull();
    expect(hThrow.getState().messages).toEqual([]);
    expect(hThrow.getState().workspaceError).toBe("Connection reset");
  });

  it("cancels pending frames and clears streamingReply on thread switch and unmount with zero post-unmount writes", async () => {
    // 1. Thread switch (abortThreadTurn)
    const hSwitch = createStreamingHarness({ useRaf: true, initialThreadId: "thr_A" });
    const pSwitch = hSwitch.controller.submitMessage("Switching mid-stream");
    await vi.waitFor(() => {
      expect(hSwitch.streamCalls.length).toBe(1);
    });
    hSwitch.streamCalls[0]!.handlers.onStart?.({
      requestId: "req_sw",
      threadId: "thr_A",
      userMessageId: "srv_u_sw",
      assistantMessageId: "srv_a_sw",
      model: "sarvam-105b",
    });
    hSwitch.streamCalls[0]!.handlers.onDelta("in-flight chunk");
    expect(hSwitch.frameQueue?.pendingCount()).toBe(1);

    hSwitch.controller.abortThreadTurn("thr_A");
    expect(hSwitch.frameQueue?.pendingCount()).toBe(0);
    expect(hSwitch.frameQueue?.cancelledIds.length).toBe(1);
    expect(hSwitch.getState().streamingReply).toBeNull();
    expect(await pSwitch).toBe(false);

    // 2. Component unmount (abortAllTurns)
    const hUnmount = createStreamingHarness({ useRaf: true, initialThreadId: "thr_U" });
    const pUnmount = hUnmount.controller.submitMessage("Unmounting mid-stream");
    await vi.waitFor(() => {
      expect(hUnmount.streamCalls.length).toBe(1);
    });
    hUnmount.streamCalls[0]!.handlers.onStart?.({
      requestId: "req_unmount",
      threadId: "thr_U",
      userMessageId: "srv_u_u",
      assistantMessageId: "srv_a_u",
      model: "sarvam-105b",
    });
    hUnmount.streamCalls[0]!.handlers.onDelta("unmount chunk");
    expect(hUnmount.frameQueue?.pendingCount()).toBe(1);

    hUnmount.setMounted(false);
    hUnmount.controller.abortAllTurns();
    expect(hUnmount.frameQueue?.pendingCount()).toBe(0);
    expect(hUnmount.frameQueue?.cancelledIds.length).toBe(1);
    expect(await pUnmount).toBe(false);
    expect(hUnmount.getState().stateWritesAfterUnmount).toBe(0);
  });
});

describe("ChatPane isolated StreamingReplyBubble and memo boundaries", () => {
  it("renders empty placeholder, incremental SafeMarkdown, and finalized message with prismDecision and Listen button", () => {
    const ts = 1_700_000_000_000;
    const expectedTime = formatLocalDateTime(ts);

    // 1. Empty streamingReply after start
    const emptyHtml = renderToStaticMarkup(
      createElement(ChatPane, {
        lastRequestId: "req-1",
        activeTopicTitle: "WAL",
        signedIn: true,
        messages: [{ id: "u-1", role: "user", text: "Explain WAL", createdAtMs: ts }],
        sending: true,
        streamingReply: { id: "a-1", text: "", createdAtMs: ts },
        streamingMessageId: "a-1",
        streamStatusMessage: "Assistant is responding",
        prefillRequest: null,
        onSubmitMessage: async () => true,
      }),
    );
    expect(emptyHtml).toContain('role="log"');
    expect(emptyHtml).toContain('aria-live="polite"');
    expect(emptyHtml).toContain('aria-busy="true"');
    expect(emptyHtml).toContain('<div class="starter-meta" aria-hidden="true">Streaming response...</div>');
    expect(emptyHtml).toContain(expectedTime);
    expect(emptyHtml).not.toContain("ws-listen-btn");

    // 2. Incremental markdown text while streaming
    const streamingHtml = renderToStaticMarkup(
      createElement(ChatPane, {
        lastRequestId: "req-1",
        activeTopicTitle: "WAL",
        signedIn: true,
        messages: [{ id: "u-1", role: "user", text: "Explain WAL", createdAtMs: ts }],
        sending: true,
        streamingReply: { id: "a-1", text: "**WAL** writes sequentially.", createdAtMs: ts },
        streamingMessageId: "a-1",
        streamStatusMessage: "Assistant is responding",
        prefillRequest: null,
        onSubmitMessage: async () => true,
      }),
    );
    expect(streamingHtml).toContain("<strong>WAL</strong> writes sequentially.");
    expect(streamingHtml).not.toContain("Streaming response...");
    expect(streamingHtml).not.toContain("ws-listen-btn");

    // 3. Finalized committed message after done
    const doneHtml = renderToStaticMarkup(
      createElement(ChatPane, {
        lastRequestId: "req-1",
        activeTopicTitle: "WAL",
        signedIn: true,
        messages: [
          { id: "u-1", role: "user", text: "Explain WAL", createdAtMs: ts },
          {
            id: "a-1",
            role: "assistant",
            text: "**WAL** writes sequentially.",
            createdAtMs: ts,
            prismDecision: {
              model: "sarvam-prism",
              route: "on_topic",
              confidence: 0.95,
              offTopicProb: 0.05,
            },
          },
        ],
        sending: false,
        streamingReply: null,
        streamingMessageId: null,
        streamStatusMessage: "Assistant response complete",
        prefillRequest: null,
        onSubmitMessage: async () => true,
      }),
    );
    expect(doneHtml).toContain("ws-prism-badge");
    expect(doneHtml).toContain("Prism: on_topic 95%");
    expect(doneHtml).toContain("ws-listen-btn");
    expect(doneHtml).not.toContain('aria-busy="true"');
  });

  it("keeps LearningMapCanvas, LearningMapSvgContent, ChatComposer, MessageList, and StreamingReplyBubble wrapped in React.memo", () => {
    const memoSymbol = Symbol.for("react.memo");
    expect((LearningMapCanvas as unknown as { readonly $$typeof?: symbol }).$$typeof).toBe(memoSymbol);
    expect((LearningMapSvgContent as unknown as { readonly $$typeof?: symbol }).$$typeof).toBe(memoSymbol);
    expect((ChatComposer as unknown as { readonly $$typeof?: symbol }).$$typeof).toBe(memoSymbol);
    expect((MessageList as unknown as { readonly $$typeof?: symbol }).$$typeof).toBe(memoSymbol);
    expect((StreamingReplyBubble as unknown as { readonly $$typeof?: symbol }).$$typeof).toBe(memoSymbol);
    expect((StreamingReplySubscriber as unknown as { readonly $$typeof?: symbol }).$$typeof).toBe(memoSymbol);
  });

  it("keeps WorkspaceView buildLearningMap, computeMapLayout, LearningMapCanvas props, ChatComposer props, and MessageList props completely stable across streamingReply frames", async () => {
    const stateSlots: unknown[] = [];
    const refSlots: Array<{ current: unknown }> = [];
    const memoSlots: Array<{ value: unknown; deps: readonly unknown[] }> = [];
    const callbackSlots: Array<{ fn: unknown; deps: readonly unknown[] }> = [];
    let stateIdx = 0;
    let refIdx = 0;
    let memoIdx = 0;
    let callbackIdx = 0;

    const streamingReplyStore = createStreamingReplyStore();
    const stableSubmit = async (): Promise<boolean> => true;
    const stableReset = (): void => {};
    const stableNoopAsync = async (): Promise<void> => {};
    const stableNoopBool = async (): Promise<boolean> => true;

    vi.resetModules();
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
            stateSlots[idx] = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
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
        useEffect: () => {},
      };
    });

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

    const sendingSet = new Set<string>(["__pending_thread__"]);
    vi.doMock("../../src/client/components/workspace/useThreadActions.js", () => ({
      useThreadActions: () => {
        const current = streamingReplyStore.getSnapshot();
        return {
          sending: current !== null,
          sendingThreadIds: current !== null ? sendingSet : new Set<string>(),
          streamingReplyStore,
          streamingMessageId: current?.id ?? null,
          streamStatusMessage: current !== null ? "Assistant is responding" : null,
          renaming: false,
          renameError: null,
          deletingThread: false,
          deleteThreadError: null,
          importing: false,
          searchNote: null,
          activeCompaction: null,
          hasMoreMessages: false,
          loadingEarlier: false,
          resetThreadLocalState: stableReset,
          handleOpenThread: stableNoopAsync,
          handleLoadEarlierMessages: stableNoopAsync,
          handleSubmitMessage: stableSubmit,
          handleSearchTranscript: stableNoopAsync,
          handleRenameThread: stableNoopBool,
          handleDeleteThread: stableNoopBool,
          handleImportJsonFile: stableNoopAsync,
        };
      },
    }));

    try {
      const learningMapMod = await import("../../src/shared/learning-map.js");
      const parsersMod = await import("../../src/client/components/workspace/parsers.js");
      const buildMapSpy = vi.spyOn(learningMapMod, "buildLearningMap");
      const layoutSpy = vi.spyOn(parsersMod, "computeMapLayout");

      const { WorkspaceView } = await import("../../src/client/components/WorkspaceView.js");
      const { LearningMapCanvas: FreshCanvas } = await import(
        "../../src/client/components/workspace/LearningMapCanvas.js"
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

      const renderWorkspace = () => {
        stateIdx = 0;
        refIdx = 0;
        memoIdx = 0;
        callbackIdx = 0;
        return WorkspaceView({
          starters: [],
          activeBundle: null,
          onSelectBundle: () => {},
          signedIn: true,
        });
      };

      // Initial render computes learningMap and layout once.
      const tree0 = renderWorkspace();
      expect(buildMapSpy).toHaveBeenCalledTimes(1);
      expect(layoutSpy).toHaveBeenCalledTimes(1);

      const canvas0 = findEl(tree0, (el) => el.type === FreshCanvas);
      const chat0 = findEl(tree0, (el) => el.type === FreshChatPane);
      expect(canvas0).not.toBeNull();
      expect(chat0).not.toBeNull();

      // Simulate 50 animation-frame streamingReply updates through the external store.
      for (let frame = 1; frame <= 50; frame += 1) {
        streamingReplyStore.set({
          id: "srv_a_stream",
          text: `Streamed content chunk ${frame}`,
          createdAtMs: 1_700_000_000_000,
        });
        const treeFrame = renderWorkspace();
        const canvasFrame = findEl(treeFrame, (el) => el.type === FreshCanvas);
        const chatFrame = findEl(treeFrame, (el) => el.type === FreshChatPane);

        // LearningMapCanvas props remain referentially identical across all streaming frames.
        expect(canvasFrame?.props?.learningMap).toBe(canvas0?.props?.learningMap);
        expect(canvasFrame?.props?.nodeCoords).toBe(canvas0?.props?.nodeCoords);
        expect(canvasFrame?.props?.onSelectNode).toBe(canvas0?.props?.onSelectNode);

        // ChatPane receives the stable streamingReplyStore while committed messages stay stable.
        expect(chatFrame?.props?.messages).toBe(chat0?.props?.messages);
        expect(chatFrame?.props?.onSubmitMessage).toBe(chat0?.props?.onSubmitMessage);
        expect(chatFrame?.props?.streamingReplyStore).toBe(streamingReplyStore);
        expect(
          (chatFrame?.props?.streamingReplyStore as StreamingReplyStore).getSnapshot()?.text,
        ).toBe(`Streamed content chunk ${frame}`);
      }

      // Zero additional buildLearningMap or computeMapLayout calls during all 50 streaming frames.
      expect(buildMapSpy).toHaveBeenCalledTimes(1);
      expect(layoutSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock("react");
      vi.doUnmock("../../src/client/components/workspace/useWorkspaceBootstrap.js");
      vi.doUnmock("../../src/client/components/workspace/useGitSnapshot.js");
      vi.doUnmock("../../src/client/components/workspace/useThreadActions.js");
      vi.resetModules();
    }
  });
});
