import { describe, expect, it, vi } from "vitest";
import type { ApiResult } from "../../src/client/api.js";
import type { ThreadSummary, TurnResponseData } from "../../src/client/components/workspace/parsers.js";
import type {
  StreamStartPayload,
  StreamTurnHandlers,
  StreamTurnResult,
} from "../../src/client/components/workspace/turn-stream.js";
import {
  createTurnSubmissionController,
  PENDING_THREAD_LOCK_KEY,
  type StreamingReply,
  type TurnSubmissionControllerDeps,
} from "../../src/client/components/workspace/useTurnSubmission.js";
import type { WorkspaceMessage } from "../../src/client/workspace-state.js";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface StreamInvocation {
  readonly threadId: string;
  readonly message: string;
  readonly handlers: StreamTurnHandlers;
  readonly signal: AbortSignal | undefined;
  readonly deferred: ReturnType<typeof createDeferred<StreamTurnResult>>;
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

function createHarness(options?: {
  initialThreadId?: string | null;
  signedIn?: boolean;
  useRaf?: boolean;
  autoResolveOnAbort?: boolean;
  createThreadImpl?: (
    signal: AbortSignal | undefined,
  ) => Promise<ApiResult<ThreadSummary>>;
}) {
  const frameQueue = options?.useRaf === true ? createMockFrameQueue() : null;
  const autoResolveOnAbort = options?.autoResolveOnAbort ?? true;
  let mounted = true;
  let signedIn = options?.signedIn ?? true;
  const activeThreadIdRef: { current: string | null } = {
    current: options?.initialThreadId ?? null,
  };
  let threads: readonly ThreadSummary[] = [];
  let messages: readonly WorkspaceMessage[] = [];
  let activeTopicTitle = "Workspace";
  let lastRequestId: string | null = null;
  let exportStatus: string | null = null;
  let workspaceError: string | null = null;
  let streamingReply: StreamingReply | null = null;
  let streamingMessageId: string | null = null;
  let streamStatusMessage: string | null = null;
  let sendingThreadIds: ReadonlySet<string> = new Set();
  let stateWriteCountAfterUnmount = 0;
  let createThreadCalls = 0;
  let creditsRefreshCalls = 0;
  let clock = 1_700_000_000_000;

  const streamCalls: StreamInvocation[] = [];

  const trackWrite = (): void => {
    if (!mounted) {
      stateWriteCountAfterUnmount += 1;
    }
  };

  const deps: TurnSubmissionControllerDeps = {
    isMounted: () => mounted,
    getSignedIn: () => signedIn,
    getActiveBundle: () => null,
    activeThreadIdRef,
    getActiveTopicTitle: () => activeTopicTitle,
    getLearningMap: () => ({
      topic: activeTopicTitle,
      nodes: [{ id: "node-start", kind: "start", label: "Start", status: "active", depth: 0, lane: 0 }],
      edges: [],
    }),
    getModels: () => [{ id: "sarvam-105b", contextLength: 128000 }],
    getSelectedModel: () => "sarvam-105b",
    getSelectedNodeId: () => "node-start",
    setThreads: (updater) => {
      trackWrite();
      threads = typeof updater === "function" ? updater(threads) : updater;
    },
    setActiveThreadId: (next) => {
      trackWrite();
      activeThreadIdRef.current = next;
    },
    setActiveTopicTitle: (next) => {
      trackWrite();
      activeTopicTitle = next;
    },
    setMessages: (updater) => {
      trackWrite();
      messages = typeof updater === "function" ? updater(messages) : updater;
    },
    setLastRequestId: (next) => {
      trackWrite();
      lastRequestId = next;
    },
    setExportStatus: (next) => {
      trackWrite();
      exportStatus = next;
    },
    setWorkspaceError: (next) => {
      trackWrite();
      workspaceError = next;
    },
    setStreamingReply: (next) => {
      trackWrite();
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
    onSendingThreadIdsChange: (next) => {
      trackWrite();
      sendingThreadIds = next;
    },
    onRefreshCredits: () => {
      creditsRefreshCalls += 1;
    },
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
    apiFetchImpl: (async (_path: string, _parser: unknown, init?: RequestInit) => {
      createThreadCalls += 1;
      if (options?.createThreadImpl !== undefined) {
        return options.createThreadImpl(init?.signal ?? undefined);
      }
      const id = `thr_created_${createThreadCalls}`;
      return {
        ok: true,
        status: 201,
        envelope: {
          success: true,
          statusCode: 201,
          responseCode: "CREATED",
          message: "created",
          requestId: `req_create_${createThreadCalls}`,
          timestamp: new Date().toISOString(),
          data: {
            id,
            title: "New Thread",
            mode: "guided_chat",
            lastActivityAt: clock,
          },
          error: null,
        },
      };
    }) as unknown as typeof import("../../src/client/api.js").apiFetch,
    streamTurnImpl: async (threadId, payload, handlers, _fetchImpl, signal) => {
      const deferred = createDeferred<StreamTurnResult>();
      streamCalls.push({
        threadId,
        message: payload.message,
        handlers,
        signal,
        deferred,
      });
      if (autoResolveOnAbort && signal !== undefined) {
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
    activeThreadIdRef,
    streamCalls,
    setMounted: (next: boolean) => {
      mounted = next;
    },
    setSignedIn: (next: boolean) => {
      signedIn = next;
    },
    replaceMessages: (next: readonly WorkspaceMessage[]) => {
      messages = next;
    },
    getState: () => ({
      threads,
      messages,
      activeTopicTitle,
      lastRequestId,
      exportStatus,
      workspaceError,
      streamingReply,
      streamingMessageId,
      streamStatusMessage,
      sendingThreadIds,
      stateWriteCountAfterUnmount,
      createThreadCalls,
      creditsRefreshCalls,
    }),
  };
}

function makeDoneData(overrides?: Partial<TurnResponseData>): TurnResponseData {
  return {
    title: "SQLite WAL",
    assistantMessage: {
      id: "srv_a1",
      contentText: "Full response",
      createdAt: 1_700_000_005_000,
    },
    ...overrides,
  };
}

describe("createTurnSubmissionController", () => {
  it("rejects same-tick double submits on a new thread so only one POST /api/threads and one stream run", async () => {
    const createDeferredResult = createDeferred<ApiResult<ThreadSummary>>();
    const h = createHarness({
      initialThreadId: null,
      createThreadImpl: () => createDeferredResult.promise,
    });

    const p1 = h.controller.submitMessage("Explain WAL");
    const p2 = h.controller.submitMessage("Explain WAL");

    expect(await p2).toBe(false);
    expect(h.getState().createThreadCalls).toBe(1);
    expect(h.getState().sendingThreadIds.has(PENDING_THREAD_LOCK_KEY)).toBe(true);

    createDeferredResult.resolve({
      ok: true,
      status: 201,
      envelope: {
        success: true,
        statusCode: 201,
        responseCode: "CREATED",
        message: "created",
        requestId: "req_c1",
        timestamp: new Date().toISOString(),
        data: { id: "thr_1", title: "New Thread", mode: "guided_chat", lastActivityAt: 1000 },
        error: null,
      },
    });

    await vi.waitFor(() => {
      expect(h.streamCalls.length).toBe(1);
    });
    expect(h.getState().sendingThreadIds.has(PENDING_THREAD_LOCK_KEY)).toBe(false);
    expect(h.getState().sendingThreadIds.has("thr_1")).toBe(true);

    h.streamCalls[0]?.deferred.resolve({
      kind: "completed",
      requestId: "req_1",
      data: makeDoneData(),
    });
    expect(await p1).toBe(true);
    expect(h.getState().sendingThreadIds.size).toBe(0);
  });

  it("tracks sending state per thread so an active stream on thread A does not lock thread B", async () => {
    const h = createHarness({ initialThreadId: "thr_A" });

    const pA = h.controller.submitMessage("Prompt A");
    await vi.waitFor(() => {
      expect(h.streamCalls.length).toBe(1);
    });

    expect(h.getState().sendingThreadIds.has("thr_A")).toBe(true);
    expect(h.getState().sendingThreadIds.has("thr_B")).toBe(false);

    // Switch to thread B and submit concurrently without being blocked by thread A.
    h.activeThreadIdRef.current = "thr_B";
    const pB = h.controller.submitMessage("Prompt B");
    await vi.waitFor(() => {
      expect(h.streamCalls.length).toBe(2);
    });

    expect(h.getState().sendingThreadIds.has("thr_A")).toBe(true);
    expect(h.getState().sendingThreadIds.has("thr_B")).toBe(true);

    h.streamCalls[0]?.deferred.resolve({
      kind: "completed",
      requestId: "req_A",
      data: makeDoneData({ title: "Thread A" }),
    });
    h.streamCalls[1]?.deferred.resolve({
      kind: "completed",
      requestId: "req_B",
      data: makeDoneData({ title: "Thread B" }),
    });

    expect(await pA).toBe(true);
    expect(await pB).toBe(true);
    expect(h.getState().sendingThreadIds.size).toBe(0);
  });

  it("isolates in-flight deltas in streamingReply across an A -> B -> A mid-stream reload and commits once on done", async () => {
    const h = createHarness({ initialThreadId: "thr_A" });

    const pA = h.controller.submitMessage("Explain WAL");
    await vi.waitFor(() => {
      expect(h.streamCalls.length).toBe(1);
    });

    const call = h.streamCalls[0]!;
    const startPayload: StreamStartPayload = {
      requestId: "req_wal",
      threadId: "thr_A",
      userMessageId: "srv_u1",
      assistantMessageId: "srv_a1",
      model: "sarvam-105b",
    };
    call.handlers.onStart?.(startPayload);
    call.handlers.onDelta("First ");

    // Simulate switching A -> B -> A where reloading thread A from D1 replaced messages
    // without any in-flight assistant bubble.
    h.activeThreadIdRef.current = "thr_B";
    h.activeThreadIdRef.current = "thr_A";
    h.replaceMessages([
      { id: "srv_u1", role: "user", text: "Explain WAL", createdAtMs: 1_700_000_000_010 },
    ]);

    call.handlers.onDelta("Second ");
    call.handlers.onDelta("Third");

    // In-flight text stays isolated in streamingReply, leaving committed messages untouched.
    expect(h.getState().messages.find((m) => m.id === "srv_a1")).toBeUndefined();
    expect(h.getState().streamingReply?.id).toBe("srv_a1");
    expect(h.getState().streamingReply?.text).toBe("First Second Third");

    call.deferred.resolve({
      kind: "completed",
      requestId: "req_wal",
      data: makeDoneData({
        assistantMessage: {
          id: "srv_a1",
          contentText: "First Second Third",
          createdAt: 1_700_000_005_000,
        },
      }),
    });
    expect(await pA).toBe(true);
    expect(h.getState().streamingReply).toBeNull();
    const committed = h.getState().messages.find((m) => m.id === "srv_a1");
    expect(committed?.text).toBe("First Second Third");
  });

  it("reconciles optimistic user message ID with start.userMessageId for offTopic tagging and error rollback", async () => {
    // 1. Completion path with offTopic tagging
    const h1 = createHarness({ initialThreadId: "thr_A" });
    const p1 = h1.controller.submitMessage("Off topic question");
    await vi.waitFor(() => {
      expect(h1.streamCalls.length).toBe(1);
    });
    expect(h1.getState().messages[0]?.id).toMatch(/^u-/);

    h1.streamCalls[0]?.handlers.onStart?.({
      requestId: "req_1",
      threadId: "thr_A",
      userMessageId: "srv_u_99",
      assistantMessageId: "srv_a_99",
      model: "sarvam-105b",
    });

    expect(h1.getState().messages.some((m) => m.id === "srv_u_99")).toBe(true);
    expect(h1.getState().messages.some((m) => m.id.startsWith("u-"))).toBe(false);

    h1.streamCalls[0]?.deferred.resolve({
      kind: "completed",
      requestId: "req_1",
      data: makeDoneData({
        assistantMessage: { id: "srv_a_99", contentText: "Detour reply", createdAt: 100 },
        decision: { model: "sarvam-prism", route: "detour", confidence: 0.9, offTopicProb: 0.85 },
      }),
    });
    expect(await p1).toBe(true);
    const taggedUser = h1.getState().messages.find((m) => m.id === "srv_u_99");
    expect(taggedUser?.offTopic).toBe(true);

    // 2. Error rollback path uses reconciled server userMessageId
    const h2 = createHarness({ initialThreadId: "thr_A" });
    const p2 = h2.controller.submitMessage("Will fail mid-stream");
    await vi.waitFor(() => {
      expect(h2.streamCalls.length).toBe(1);
    });
    h2.streamCalls[0]?.handlers.onStart?.({
      requestId: "req_2",
      threadId: "thr_A",
      userMessageId: "srv_u_fail",
      assistantMessageId: "srv_a_fail",
      model: "sarvam-105b",
    });
    h2.streamCalls[0]?.deferred.resolve({
      kind: "error",
      status: 502,
      requestId: "req_2",
      message: "Upstream failed.",
    });
    expect(await p2).toBe(false);
    expect(h2.getState().messages).toEqual([]);
    expect(h2.getState().workspaceError).toBe("Upstream failed.");
  });

  it("aborts a single thread turn cleanly without surfacing an error banner", async () => {
    const h = createHarness({ initialThreadId: "thr_A" });

    const pA = h.controller.submitMessage("Prompt A");
    await vi.waitFor(() => {
      expect(h.streamCalls.length).toBe(1);
    });
    expect(h.streamCalls[0]?.signal?.aborted).toBe(false);

    h.controller.abortThreadTurn("thr_A");

    expect(h.streamCalls[0]?.signal?.aborted).toBe(true);
    expect(await pA).toBe(false);
    expect(h.getState().workspaceError).toBeNull();
    expect(h.getState().sendingThreadIds.size).toBe(0);
    expect(h.getState().creditsRefreshCalls).toBe(0);
  });

  it("aborts all turns on unmount and performs zero post-unmount state updates", async () => {
    const h = createHarness({ initialThreadId: "thr_A" });

    const pA = h.controller.submitMessage("Prompt A");
    await vi.waitFor(() => {
      expect(h.streamCalls.length).toBe(1);
    });

    h.setMounted(false);
    h.controller.abortAllTurns();

    expect(h.streamCalls[0]?.signal?.aborted).toBe(true);
    expect(await pA).toBe(false);
    expect(h.getState().stateWriteCountAfterUnmount).toBe(0);
  });

  it("rejects same-tick double submits on an existing thread", async () => {
    const h = createHarness({ initialThreadId: "thr_existing" });

    const p1 = h.controller.submitMessage("First prompt");
    const p2 = h.controller.submitMessage("Duplicate prompt");

    expect(await p2).toBe(false);
    await vi.waitFor(() => {
      expect(h.streamCalls.length).toBe(1);
    });

    h.streamCalls[0]?.deferred.resolve({
      kind: "completed",
      requestId: "req_existing",
      data: makeDoneData(),
    });
    expect(await p1).toBe(true);
    expect(h.streamCalls.length).toBe(1);
  });

  it("aborts in-flight thread creation on unmount with zero post-unmount state writes", async () => {
    let capturedCreateSignal: AbortSignal | undefined;
    const createDeferredResult = createDeferred<ApiResult<ThreadSummary>>();
    const h = createHarness({
      initialThreadId: null,
      createThreadImpl: (signal) => {
        capturedCreateSignal = signal;
        return createDeferredResult.promise;
      },
    });

    const p1 = h.controller.submitMessage("Start new thread");
    expect(capturedCreateSignal?.aborted).toBe(false);

    h.setMounted(false);
    h.controller.abortAllTurns();
    expect(capturedCreateSignal?.aborted).toBe(true);

    createDeferredResult.resolve({
      ok: true,
      status: 201,
      envelope: {
        success: true,
        statusCode: 201,
        responseCode: "CREATED",
        message: "created",
        requestId: "req_late",
        timestamp: new Date().toISOString(),
        data: { id: "thr_late", title: "Late", mode: "guided_chat", lastActivityAt: 2000 },
        error: null,
      },
    });

    expect(await p1).toBe(false);
    expect(h.streamCalls.length).toBe(0);
    expect(h.getState().stateWriteCountAfterUnmount).toBe(0);
  });

  it("preserves a resubmitted turn's streaming reply and pending frame flush when the aborted turn settles later", async () => {
    const h = createHarness({
      initialThreadId: "thr_A",
      useRaf: true,
      autoResolveOnAbort: false,
    });

    const p1 = h.controller.submitMessage("First slow prompt");
    await vi.waitFor(() => {
      expect(h.streamCalls.length).toBe(1);
    });
    const firstCall = h.streamCalls[0];
    expect(firstCall).toBeDefined();
    if (firstCall === undefined) {
      return;
    }

    firstCall.handlers.onStart?.({
      requestId: "req_1",
      threadId: "thr_A",
      userMessageId: "srv_u1",
      assistantMessageId: "srv_a1",
      model: "sarvam-105b",
    });
    firstCall.handlers.onDelta("Stale partial ");
    expect(h.frameQueue?.pendingCount()).toBe(1);

    // Abort turn 1 and immediately resubmit on the same thread before turn 1 settles.
    h.controller.abortThreadTurn("thr_A");
    expect(firstCall.signal?.aborted).toBe(true);
    expect(h.frameQueue?.pendingCount()).toBe(0);

    const p2 = h.controller.submitMessage("Second fast prompt");
    await vi.waitFor(() => {
      expect(h.streamCalls.length).toBe(2);
    });
    const secondCall = h.streamCalls[1];
    expect(secondCall).toBeDefined();
    if (secondCall === undefined) {
      return;
    }

    secondCall.handlers.onStart?.({
      requestId: "req_2",
      threadId: "thr_A",
      userMessageId: "srv_u2",
      assistantMessageId: "srv_a2",
      model: "sarvam-105b",
    });
    secondCall.handlers.onDelta("Fresh reply chunk");
    expect(h.frameQueue?.pendingCount()).toBe(1);
    expect(h.getState().streamingMessageId).toBe("srv_a2");
    expect(h.getState().streamStatusMessage).toBe("Assistant is responding");

    // Turn 1 settles after turn 2 is already active with a pending animation-frame flush.
    firstCall.deferred.resolve({ kind: "aborted", requestId: null });
    expect(await p1).toBe(false);

    // Turn 2's pending frame, streaming state, status, and lock remain completely intact.
    expect(h.frameQueue?.pendingCount()).toBe(1);
    expect(h.getState().streamingReply).toEqual({
      id: "srv_a2",
      text: "",
      createdAtMs: expect.any(Number),
    });
    expect(h.getState().streamingMessageId).toBe("srv_a2");
    expect(h.getState().streamStatusMessage).toBe("Assistant is responding");
    expect(h.getState().sendingThreadIds.has("thr_A")).toBe(true);

    // Flushing turn 2's frame renders the fresh delta text.
    expect(h.frameQueue?.flushNext()).toBe(true);
    expect(h.getState().streamingReply?.id).toBe("srv_a2");
    expect(h.getState().streamingReply?.text).toBe("Fresh reply chunk");

    secondCall.deferred.resolve({
      kind: "completed",
      requestId: "req_2",
      data: makeDoneData({
        assistantMessage: {
          id: "srv_a2",
          contentText: "Fresh reply chunk",
          createdAt: 1_700_000_009_000,
        },
      }),
    });
    expect(await p2).toBe(true);
    expect(h.getState().streamingReply).toBeNull();
    expect(h.getState().streamStatusMessage).toBe("Assistant response complete");
    expect(h.getState().sendingThreadIds.size).toBe(0);
    expect(h.getState().messages.some((m) => m.id === "srv_a2" && m.text === "Fresh reply chunk")).toBe(true);
  });

  it("preserves a resubmitted turn when the aborted turn rejects with an exception after resubmit", async () => {
    const h = createHarness({
      initialThreadId: "thr_A",
      useRaf: true,
      autoResolveOnAbort: false,
    });

    const p1 = h.controller.submitMessage("First prompt");
    await vi.waitFor(() => {
      expect(h.streamCalls.length).toBe(1);
    });
    const firstCall = h.streamCalls[0];
    expect(firstCall).toBeDefined();
    if (firstCall === undefined) {
      return;
    }

    h.controller.abortThreadTurn("thr_A");
    const p2 = h.controller.submitMessage("Second prompt");
    await vi.waitFor(() => {
      expect(h.streamCalls.length).toBe(2);
    });
    const secondCall = h.streamCalls[1];
    expect(secondCall).toBeDefined();
    if (secondCall === undefined) {
      return;
    }

    secondCall.handlers.onStart?.({
      requestId: "req_2",
      threadId: "thr_A",
      userMessageId: "srv_u2",
      assistantMessageId: "srv_a2",
      model: "sarvam-105b",
    });
    secondCall.handlers.onDelta("Live second stream");
    expect(h.frameQueue?.pendingCount()).toBe(1);

    // Aborted turn 1 rejects asynchronously with an AbortError after turn 2 is streaming.
    firstCall.deferred.reject(new DOMException("The operation was aborted.", "AbortError"));
    expect(await p1).toBe(false);

    expect(h.frameQueue?.pendingCount()).toBe(1);
    expect(h.getState().streamingMessageId).toBe("srv_a2");
    expect(h.getState().streamStatusMessage).toBe("Assistant is responding");
    expect(h.getState().workspaceError).toBeNull();
    expect(h.getState().sendingThreadIds.has("thr_A")).toBe(true);

    expect(h.frameQueue?.flushNext()).toBe(true);
    expect(h.getState().streamingReply?.text).toBe("Live second stream");

    secondCall.deferred.resolve({
      kind: "completed",
      requestId: "req_2",
      data: makeDoneData({
        assistantMessage: {
          id: "srv_a2",
          contentText: "Live second stream",
          createdAt: 1_700_000_010_000,
        },
      }),
    });
    expect(await p2).toBe(true);
    expect(h.getState().sendingThreadIds.size).toBe(0);
  });

  it("surfaces workspace error and failure status when POST /api/threads rejects with a network error", async () => {
    const h = createHarness({
      initialThreadId: null,
      createThreadImpl: () => Promise.reject(new TypeError("Failed to fetch")),
    });

    const result = await h.controller.submitMessage("Start offline thread");

    expect(result).toBe(false);
    expect(h.streamCalls.length).toBe(0);
    expect(h.getState().workspaceError).toBe("Failed to fetch");
    expect(h.getState().streamStatusMessage).toBe("Assistant response failed");
    expect(h.getState().sendingThreadIds.size).toBe(0);
  });

  it("does not overwrite workspace error if user switched threads before POST /api/threads rejected", async () => {
    const createDeferredResult = createDeferred<ApiResult<ThreadSummary>>();
    const h = createHarness({
      initialThreadId: null,
      createThreadImpl: () => createDeferredResult.promise,
    });

    const p1 = h.controller.submitMessage("Start offline thread");
    h.activeThreadIdRef.current = "thr_existing";
    createDeferredResult.reject(new TypeError("Failed to fetch"));

    expect(await p1).toBe(false);
    expect(h.getState().workspaceError).toBeNull();
    expect(h.getState().streamStatusMessage).toBeNull();
    expect(h.getState().sendingThreadIds.size).toBe(0);
  });
});
