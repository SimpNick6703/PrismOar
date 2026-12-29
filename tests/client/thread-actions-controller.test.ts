import { describe, expect, it, vi } from "vitest";
import type { ApiResult } from "../../src/client/api.js";
import type { ThreadSummary } from "../../src/client/components/workspace/parsers.js";
import {
  createThreadActionsController,
  type ThreadActionsControllerDeps,
} from "../../src/client/components/workspace/thread-actions-controller.js";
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

function makeEnvelope<T>(data: T | null, overrides?: {
  readonly success?: boolean;
  readonly statusCode?: number;
  readonly responseCode?: string;
  readonly message?: string;
  readonly requestId?: string;
}) {
  return {
    success: overrides?.success ?? true,
    statusCode: overrides?.statusCode ?? 200,
    responseCode: overrides?.responseCode ?? "OK",
    message: overrides?.message ?? "ok",
    requestId: overrides?.requestId ?? "req_1",
    timestamp: "2026-12-28T00:00:00.000Z",
    data,
    error: null,
  };
}

interface HarnessOptions {
  readonly signedIn?: boolean;
  readonly initialThreads?: readonly ThreadSummary[];
  readonly initialActiveThreadId?: string | null;
  readonly initialMessages?: readonly WorkspaceMessage[];
  readonly apiFetchImpl: typeof import("../../src/client/api.js").apiFetch;
}

function createHarness(options: HarnessOptions) {
  let mounted = true;
  let signedIn = options.signedIn ?? true;
  let threads: readonly ThreadSummary[] = options.initialThreads ?? [];
  let messages: readonly WorkspaceMessage[] = options.initialMessages ?? [];
  let activeThreadId: string | null = options.initialActiveThreadId ?? null;
  const activeThreadIdRef: { current: string | null } = { current: activeThreadId };

  let inSetThreadsUpdater = false;
  let onThreadsLoadedCalledInsideUpdater = false;
  const parentSyncedThreads: Array<readonly ThreadSummary[]> = [];
  const stateCallsAfterUnmount: string[] = [];

  function trackSetter<T>(name: string, fn: (next: T) => void): (next: T) => void {
    return (next: T) => {
      if (!mounted) {
        stateCallsAfterUnmount.push(name);
      }
      fn(next);
    };
  }

  let renaming = false;
  let renameError: string | null = null;
  let deletingThread = false;
  let deleteThreadError: string | null = null;
  let importing = false;
  let searchNote: string | null = null;
  let hasMoreMessages = false;
  let loadingEarlier = false;
  let activeTopicTitle = "Initial Topic";
  let exportStatus: string | null = null;
  let workspaceError: string | null = null;
  let lastRequestId: string | null = null;

  const abortThreadTurn = vi.fn();
  const abortAllTurns = vi.fn();
  const resetStreamUiState = vi.fn();
  const clearGitSnapshot = vi.fn();
  const requestViewReset = vi.fn();
  const requestComposerText = vi.fn();

  const deps: ThreadActionsControllerDeps = {
    apiFetchImpl: options.apiFetchImpl,
    isMounted: () => mounted,
    getSignedIn: () => signedIn,
    activeThreadIdRef,
    getThreads: () => threads,
    getWorkspacePrefetch: () => null,
    onThreadsLoaded: (next) => {
      if (!mounted) {
        stateCallsAfterUnmount.push("onThreadsLoaded");
      }
      if (inSetThreadsUpdater) {
        onThreadsLoadedCalledInsideUpdater = true;
      }
      parentSyncedThreads.push(next);
    },
    setThreads: (updater) => {
      if (!mounted) {
        stateCallsAfterUnmount.push("setThreads");
      }
      if (typeof updater === "function") {
        inSetThreadsUpdater = true;
        try {
          threads = updater(threads);
        } finally {
          inSetThreadsUpdater = false;
        }
      } else {
        threads = updater;
      }
    },
    setActiveThreadId: trackSetter("setActiveThreadId", (next) => {
      activeThreadId = next;
    }),
    setUsingStarterPreview: trackSetter("setUsingStarterPreview", () => {}),
    setActiveTopicTitle: trackSetter("setActiveTopicTitle", (next) => {
      activeTopicTitle = next;
    }),
    setSelectedNodeId: trackSetter("setSelectedNodeId", () => {}),
    setMessages: (updater) => {
      if (!mounted) {
        stateCallsAfterUnmount.push("setMessages");
      }
      messages = typeof updater === "function" ? updater(messages) : updater;
    },
    setLastRequestId: trackSetter("setLastRequestId", (next) => {
      lastRequestId = next;
    }),
    setExportStatus: trackSetter("setExportStatus", (next) => {
      exportStatus = next;
    }),
    setWorkspaceError: trackSetter("setWorkspaceError", (next) => {
      workspaceError = next;
    }),
    setRenaming: trackSetter("setRenaming", (next) => {
      renaming = next;
    }),
    setRenameError: trackSetter("setRenameError", (next) => {
      renameError = next;
    }),
    setDeletingThread: trackSetter("setDeletingThread", (next) => {
      deletingThread = next;
    }),
    setDeleteThreadError: trackSetter("setDeleteThreadError", (next) => {
      deleteThreadError = next;
    }),
    setImporting: trackSetter("setImporting", (next) => {
      importing = next;
    }),
    setSearchNote: trackSetter("setSearchNote", (next) => {
      searchNote = next;
    }),
    setActiveCompaction: trackSetter("setActiveCompaction", () => {}),
    setHasMoreMessages: trackSetter("setHasMoreMessages", (next) => {
      hasMoreMessages = next;
    }),
    setLoadingEarlier: trackSetter("setLoadingEarlier", (next) => {
      loadingEarlier = next;
    }),
    requestViewReset: () => {
      if (!mounted) stateCallsAfterUnmount.push("requestViewReset");
      requestViewReset();
    },
    requestComposerText: (text) => {
      if (!mounted) stateCallsAfterUnmount.push("requestComposerText");
      requestComposerText(text);
    },
    clearGitSnapshot: () => {
      if (!mounted) stateCallsAfterUnmount.push("clearGitSnapshot");
      clearGitSnapshot();
    },
    abortThreadTurn,
    abortAllTurns,
    resetStreamUiState,
  };

  const controller = createThreadActionsController(deps);

  return {
    controller,
    activeThreadIdRef,
    unmount: () => {
      mounted = false;
      controller.dispose();
    },
    setSignedIn: (next: boolean) => {
      signedIn = next;
    },
    getState: () => ({
      threads,
      messages,
      activeThreadId,
      renaming,
      renameError,
      deletingThread,
      deleteThreadError,
      importing,
      searchNote,
      hasMoreMessages,
      loadingEarlier,
      activeTopicTitle,
      exportStatus,
      workspaceError,
      lastRequestId,
      parentSyncedThreads,
      onThreadsLoadedCalledInsideUpdater,
      stateCallsAfterUnmount,
    }),
    spies: {
      abortThreadTurn,
      abortAllTurns,
      resetStreamUiState,
      clearGitSnapshot,
    },
  };
}

describe("createThreadActionsController", () => {
  it("never calls onThreadsLoaded inside a setThreads updater during delete, rename, or open 404", async () => {
    const t1: ThreadSummary = { id: "thr_1", title: "Alpha", mode: "guided_chat", lastActivityAt: 100 };
    const t2: ThreadSummary = { id: "thr_2", title: "Beta", mode: "guided_chat", lastActivityAt: 200 };

    const apiFetchImpl = (async (path: string, _parser: unknown, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        return {
          ok: true,
          status: 200,
          envelope: makeEnvelope({ id: "thr_1", title: "Alpha Renamed", updated: true }),
        } as ApiResult<never>;
      }
      if (init?.method === "DELETE") {
        return {
          ok: true,
          status: 200,
          envelope: makeEnvelope({ id: "thr_1", deleted: true }),
        } as ApiResult<never>;
      }
      if (path === "/api/threads/thr_2") {
        return {
          ok: false,
          status: 404,
          envelope: makeEnvelope(null, { success: false, statusCode: 404, message: "Not found" }),
        } as ApiResult<never>;
      }
      return { ok: false, status: 500, envelope: null } as ApiResult<never>;
    }) as unknown as typeof import("../../src/client/api.js").apiFetch;

    const h = createHarness({
      initialThreads: [t1, t2],
      initialActiveThreadId: "thr_1",
      apiFetchImpl,
    });

    expect(await h.controller.handleRenameThread("Alpha Renamed")).toBe(true);
    expect(h.getState().onThreadsLoadedCalledInsideUpdater).toBe(false);
    expect(h.getState().parentSyncedThreads.at(-1)).toEqual([
      { ...t1, title: "Alpha Renamed" },
      t2,
    ]);

    expect(await h.controller.handleDeleteThread()).toBe(true);
    expect(h.getState().onThreadsLoadedCalledInsideUpdater).toBe(false);
    expect(h.getState().threads).toEqual([t2]);
    expect(h.getState().parentSyncedThreads.at(-1)).toEqual([t2]);

    expect(await h.controller.handleOpenThread("thr_2")).toBe(false);
    expect(h.getState().onThreadsLoadedCalledInsideUpdater).toBe(false);
    expect(h.getState().threads).toEqual([]);
    expect(h.getState().parentSyncedThreads.at(-1)).toEqual([]);
  });

  it("enforces same-tick synchronous locks on rename, delete, import, and load-earlier", async () => {
    const renameDeferred = createDeferred<ApiResult<never>>();
    const deleteDeferred = createDeferred<ApiResult<never>>();
    const importDeferred = createDeferred<ApiResult<never>>();
    const earlierDeferred = createDeferred<ApiResult<never>>();
    const calls: string[] = [];

    const apiFetchImpl = (async (path: string, _parser: unknown, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push(`${method} ${path}`);
      if (method === "PATCH") return renameDeferred.promise;
      if (method === "DELETE") return deleteDeferred.promise;
      if (path === "/api/threads/import-json") return importDeferred.promise;
      if (path.includes("?before=")) return earlierDeferred.promise;
      if (path === "/api/threads/thr_1") {
        return {
          ok: true,
          status: 200,
          envelope: makeEnvelope({
            thread: { id: "thr_1", title: "Thread 1" },
            compaction: null,
            messages: [{ id: "m2", role: "user", contentText: "Hello", createdAt: 200 }],
            pagination: { hasMore: true, nextBefore: "200:m2" },
          }),
        } as ApiResult<never>;
      }
      return { ok: true, status: 200, envelope: makeEnvelope([]) } as ApiResult<never>;
    }) as unknown as typeof import("../../src/client/api.js").apiFetch;

    const h = createHarness({
      initialThreads: [{ id: "thr_1", title: "Thread 1", mode: "guided_chat", lastActivityAt: 100 }],
      initialActiveThreadId: "thr_1",
      apiFetchImpl,
    });

    // Open thread first to populate pagination state.
    expect(await h.controller.handleOpenThread("thr_1")).toBe(true);
    calls.length = 0;

    // Rapid same-tick load-earlier calls -> only 1 fetch.
    const e1 = h.controller.handleLoadEarlierMessages();
    const e2 = h.controller.handleLoadEarlierMessages();
    expect(calls.filter((c) => c.includes("?before="))).toHaveLength(1);
    earlierDeferred.resolve({
      ok: true,
      status: 200,
      envelope: makeEnvelope({
        thread: { id: "thr_1", title: "Thread 1" },
        compaction: null,
        messages: [{ id: "m1", role: "user", contentText: "Earlier", createdAt: 100 }],
        pagination: { hasMore: false, nextBefore: null },
      }),
    } as ApiResult<never>);
    await Promise.all([e1, e2]);

    // Rapid same-tick rename calls -> only 1 PATCH.
    const r1 = h.controller.handleRenameThread("New Title");
    const r2 = h.controller.handleRenameThread("Duplicate Title");
    expect(calls.filter((c) => c.startsWith("PATCH "))).toHaveLength(1);
    renameDeferred.resolve({
      ok: true,
      status: 200,
      envelope: makeEnvelope({ id: "thr_1", title: "New Title", updated: true }),
    } as ApiResult<never>);
    expect(await r1).toBe(true);
    expect(await r2).toBe(false);

    // Rapid same-tick delete calls -> only 1 DELETE.
    const d1 = h.controller.handleDeleteThread();
    const d2 = h.controller.handleDeleteThread();
    expect(calls.filter((c) => c.startsWith("DELETE "))).toHaveLength(1);
    deleteDeferred.resolve({
      ok: true,
      status: 200,
      envelope: makeEnvelope({ id: "thr_1", deleted: true }),
    } as ApiResult<never>);
    expect(await d1).toBe(true);
    expect(await d2).toBe(false);

    // Rapid same-tick import calls -> only 1 POST /api/threads/import-json.
    const validFile = new File(
      [JSON.stringify({ title: "Imported", messages: [{ role: "user", text: "Hi" }] })],
      "thread.json",
      { type: "application/json" },
    );
    const i1 = h.controller.handleImportJsonFile(validFile);
    const i2 = h.controller.handleImportJsonFile(validFile);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls.filter((c) => c === "POST /api/threads/import-json")).toHaveLength(1);
    importDeferred.resolve({
      ok: false,
      status: 400,
      envelope: makeEnvelope(null, { success: false, statusCode: 400, message: "Bad import" }),
    } as ApiResult<never>);
    await Promise.all([i1, i2]);
  });

  it("aborts in-flight rename, delete, import, and load-earlier on unmount with zero post-unmount state updates", async () => {
    const signals: AbortSignal[] = [];
    const deferreds: Array<ReturnType<typeof createDeferred<ApiResult<never>>>> = [];

    const apiFetchImpl = (async (path: string, _parser: unknown, init?: RequestInit) => {
      if (path === "/api/threads/thr_1" && (init?.method ?? "GET") === "GET") {
        return {
          ok: true,
          status: 200,
          envelope: makeEnvelope({
            thread: { id: "thr_1", title: "Thread 1" },
            compaction: null,
            messages: [{ id: "m2", role: "user", contentText: "Hi", createdAt: 200 }],
            pagination: { hasMore: true, nextBefore: "200:m2" },
          }),
        } as ApiResult<never>;
      }
      if (init?.signal !== undefined && init.signal !== null) {
        signals.push(init.signal);
      }
      const d = createDeferred<ApiResult<never>>();
      deferreds.push(d);
      return d.promise;
    }) as unknown as typeof import("../../src/client/api.js").apiFetch;

    const h = createHarness({
      initialThreads: [{ id: "thr_1", title: "Thread 1", mode: "guided_chat", lastActivityAt: 100 }],
      initialActiveThreadId: "thr_1",
      apiFetchImpl,
    });

    await h.controller.handleOpenThread("thr_1");

    const file = new File(
      [JSON.stringify({ title: "Imported", messages: [{ role: "user", text: "Hi" }] })],
      "thread.json",
      { type: "application/json" },
    );

    const pEarlier = h.controller.handleLoadEarlierMessages();
    const pRename = h.controller.handleRenameThread("Renamed");
    const pDelete = h.controller.handleDeleteThread();
    const pImport = h.controller.handleImportJsonFile(file);

    // Wait for file.text() microtask so import reaches apiFetch.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(signals.length).toBe(4);
    expect(signals.every((s) => !s.aborted)).toBe(true);

    // Unmount aborts all active controllers.
    h.unmount();
    expect(signals.every((s) => s.aborted)).toBe(true);

    // Resolve/reject all deferreds after unmount -> zero state updates allowed.
    for (const d of deferreds) {
      d.reject(new DOMException("Aborted", "AbortError"));
    }
    await Promise.all([pEarlier, pRename, pDelete, pImport]);
    expect(h.getState().stateCallsAfterUnmount).toEqual([]);
  });

  it("syncs parent threads and resets local state and messages on 404 in open and rename flows", async () => {
    const t1: ThreadSummary = { id: "thr_1", title: "Gone", mode: "guided_chat", lastActivityAt: 100 };
    const t2: ThreadSummary = { id: "thr_2", title: "Other", mode: "guided_chat", lastActivityAt: 200 };

    const apiFetchImpl = (async () => ({
      ok: false,
      status: 404,
      envelope: makeEnvelope(null, { success: false, statusCode: 404, message: "Not found" }),
    }) as ApiResult<never>) as unknown as typeof import("../../src/client/api.js").apiFetch;

    // 1. Rename 404 on active thread clears messages, resets local state, syncs parent, and keeps renameError.
    const hRename = createHarness({
      initialThreads: [t1, t2],
      initialActiveThreadId: "thr_1",
      initialMessages: [{ id: "m1", role: "user", text: "Stale message", createdAtMs: 100 }],
      apiFetchImpl,
    });
    expect(await hRename.controller.handleRenameThread("Updated")).toBe(false);
    expect(hRename.getState().threads).toEqual([t2]);
    expect(hRename.getState().parentSyncedThreads.at(-1)).toEqual([t2]);
    expect(hRename.getState().activeThreadId).toBeNull();
    expect(hRename.activeThreadIdRef.current).toBeNull();
    expect(hRename.getState().messages).toEqual([]);
    expect(hRename.getState().renameError).toBe("Thread no longer exists.");
    expect(hRename.spies.clearGitSnapshot).toHaveBeenCalledTimes(1);

    // 2. Open 404 on active thread clears messages, resets local state, and syncs parent.
    const hOpen = createHarness({
      initialThreads: [t1, t2],
      initialActiveThreadId: "thr_1",
      initialMessages: [{ id: "m1", role: "user", text: "Stale message", createdAtMs: 100 }],
      apiFetchImpl,
    });
    expect(await hOpen.controller.handleOpenThread("thr_1")).toBe(false);
    expect(hOpen.getState().threads).toEqual([t2]);
    expect(hOpen.getState().parentSyncedThreads.at(-1)).toEqual([t2]);
    expect(hOpen.getState().activeThreadId).toBeNull();
    expect(hOpen.activeThreadIdRef.current).toBeNull();
    expect(hOpen.getState().messages).toEqual([]);
    expect(hOpen.spies.clearGitSnapshot).toHaveBeenCalledTimes(1);
  });

  it("does not overwrite exportStatus with import success when follow-up open fails or is superseded", async () => {
    // Case 1: open fails with 500 -> exportStatus keeps open error, NOT import success.
    const failingOpenApi = (async (path: string) => {
      if (path === "/api/threads/import-json") {
        return {
          ok: true,
          status: 200,
          envelope: makeEnvelope({ id: "thr_imported", title: "Imported", deduplicated: false }),
        } as ApiResult<never>;
      }
      if (path === "/api/threads") {
        return {
          ok: true,
          status: 200,
          envelope: makeEnvelope([
            { id: "thr_imported", title: "Imported", mode: "guided_chat", lastActivityAt: 100 },
          ]),
        } as ApiResult<never>;
      }
      return {
        ok: false,
        status: 500,
        envelope: makeEnvelope(null, { success: false, statusCode: 500, message: "Open failed" }),
      } as ApiResult<never>;
    }) as unknown as typeof import("../../src/client/api.js").apiFetch;

    const file = new File(
      [JSON.stringify({ title: "Imported", messages: [{ role: "user", text: "Hi" }] })],
      "thread.json",
      { type: "application/json" },
    );

    const h1 = createHarness({ apiFetchImpl: failingOpenApi });
    await h1.controller.handleImportJsonFile(file);
    expect(h1.getState().exportStatus).toBe("Open failed");

    // Case 2: open is superseded by opening another thread -> exportStatus is NOT overwritten with import success.
    const importedOpenDeferred = createDeferred<ApiResult<never>>();
    const supersededApi = (async (path: string) => {
      if (path === "/api/threads/import-json") {
        return {
          ok: true,
          status: 200,
          envelope: makeEnvelope({ id: "thr_imported", title: "Imported", deduplicated: false }),
        } as ApiResult<never>;
      }
      if (path === "/api/threads") {
        return {
          ok: true,
          status: 200,
          envelope: makeEnvelope([
            { id: "thr_imported", title: "Imported", mode: "guided_chat", lastActivityAt: 100 },
            { id: "thr_other", title: "Other", mode: "guided_chat", lastActivityAt: 200 },
          ]),
        } as ApiResult<never>;
      }
      if (path === "/api/threads/thr_imported") {
        return importedOpenDeferred.promise;
      }
      if (path === "/api/threads/thr_other") {
        return {
          ok: true,
          status: 200,
          envelope: makeEnvelope({
            thread: { id: "thr_other", title: "Other" },
            compaction: null,
            messages: [],
            pagination: { hasMore: false, nextBefore: null },
          }),
        } as ApiResult<never>;
      }
      return { ok: false, status: 404, envelope: null } as ApiResult<never>;
    }) as unknown as typeof import("../../src/client/api.js").apiFetch;

    const h2 = createHarness({ apiFetchImpl: supersededApi });
    const importPromise = h2.controller.handleImportJsonFile(file);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // User opens another thread before thr_imported finishes loading.
    expect(await h2.controller.handleOpenThread("thr_other")).toBe(true);
    importedOpenDeferred.resolve({
      ok: true,
      status: 200,
      envelope: makeEnvelope({
        thread: { id: "thr_imported", title: "Imported" },
        compaction: null,
        messages: [],
        pagination: { hasMore: false, nextBefore: null },
      }),
    } as ApiResult<never>);
    await importPromise;

    expect(h2.getState().activeThreadId).toBe("thr_other");
    expect(h2.getState().exportStatus).toBeNull();

    // Case 3: open succeeds and stays current -> sets appropriate import success banner.
    const successApi = (async (path: string) => {
      if (path === "/api/threads/import-json") {
        return {
          ok: true,
          status: 200,
          envelope: makeEnvelope({ id: "thr_ok", title: "Imported OK", deduplicated: false }),
        } as ApiResult<never>;
      }
      if (path === "/api/threads") {
        return {
          ok: true,
          status: 200,
          envelope: makeEnvelope([
            { id: "thr_ok", title: "Imported OK", mode: "guided_chat", lastActivityAt: 300 },
          ]),
        } as ApiResult<never>;
      }
      return {
        ok: true,
        status: 200,
        envelope: makeEnvelope({
          thread: { id: "thr_ok", title: "Imported OK" },
          compaction: null,
          messages: [],
          pagination: { hasMore: false, nextBefore: null },
        }),
      } as ApiResult<never>;
    }) as unknown as typeof import("../../src/client/api.js").apiFetch;

    const h3 = createHarness({ apiFetchImpl: successApi });
    await h3.controller.handleImportJsonFile(file);
    expect(h3.getState().activeThreadId).toBe("thr_ok");
    expect(h3.getState().exportStatus).toBe("Imported thread JSON.");
  });

  it("aborts in-flight requests on resetThreadLocalState and releases locks for subsequent actions", async () => {
    const renameDeferred = createDeferred<ApiResult<never>>();
    let renameSignal: AbortSignal | null | undefined;
    let renameCalls = 0;

    const apiFetchImpl = (async (_path: string, _parser: unknown, init?: RequestInit) => {
      renameCalls += 1;
      renameSignal = init?.signal;
      if (renameCalls === 1) return renameDeferred.promise;
      return {
        ok: true,
        status: 200,
        envelope: makeEnvelope({ id: "thr_1", title: "After Reset", updated: true }),
      } as ApiResult<never>;
    }) as unknown as typeof import("../../src/client/api.js").apiFetch;

    const h = createHarness({
      initialThreads: [{ id: "thr_1", title: "Initial", mode: "guided_chat", lastActivityAt: 100 }],
      initialActiveThreadId: "thr_1",
      apiFetchImpl,
    });

    const p1 = h.controller.handleRenameThread("First Attempt");
    expect(renameSignal?.aborted).toBe(false);

    h.controller.resetThreadLocalState();
    expect(renameSignal?.aborted).toBe(true);
    expect(h.getState().renaming).toBe(false);

    renameDeferred.reject(new DOMException("Aborted", "AbortError"));
    expect(await p1).toBe(false);

    // Lock was released on reset, so a subsequent rename succeeds.
    expect(await h.controller.handleRenameThread("After Reset")).toBe(true);
    expect(h.getState().activeTopicTitle).toBe("After Reset");
  });
});
