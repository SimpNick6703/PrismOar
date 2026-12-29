import { describe, expect, it, vi } from "vitest";
import type { ApiResult } from "../../src/client/api.js";
import {
  buildThreadExportFiles,
  finalizeGitExportHead,
  parseGitExportPrepareResult,
  type GitExportHeadData,
  type GitSnapshotState,
} from "../../src/client/components/workspace/git-export.js";
import {
  createGitSnapshotController,
  type GitSnapshotControllerDeps,
} from "../../src/client/components/workspace/git-snapshot-controller.js";
import type { LearningMap } from "../../src/shared/learning-map.js";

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
    requestId: overrides?.requestId ?? "req_git_1",
    timestamp: "2026-12-28T00:00:00.000Z",
    data,
    error: null,
  };
}

const EMPTY_MAP: LearningMap = {
  nodes: [],
  edges: [],
};

interface GitHarnessOptions {
  readonly signedIn?: boolean;
  readonly initialThreadId?: string | null;
  readonly apiFetchImpl: typeof import("../../src/client/api.js").apiFetch;
  readonly finalizeGitExportHeadImpl?: (
    threadId: string,
    payload: { readonly repoName: string; readonly headSha: string; readonly contentSha256: string },
    signal?: AbortSignal,
  ) => Promise<ApiResult<GitExportHeadData>>;
}

function createGitHarness(options: GitHarnessOptions) {
  let mounted = true;
  let signedIn = options.signedIn ?? true;
  const activeThreadIdRef: { current: string | null } = {
    current: options.initialThreadId ?? "thr_1",
  };
  let preparingGitSnapshot = false;
  let gitSnapshot: GitSnapshotState | null = null;
  let finalizingGitHead = false;
  let gitFinalizeError: string | null = null;
  let lastRequestId: string | null = null;
  let workspaceError: string | null = null;
  const stateCallsAfterUnmount: string[] = [];

  function track<T>(name: string, fn: (next: T) => void): (next: T) => void {
    return (next: T) => {
      if (!mounted) stateCallsAfterUnmount.push(name);
      fn(next);
    };
  }

  const deps: GitSnapshotControllerDeps = {
    apiFetchImpl: options.apiFetchImpl,
    loadGitExportImpl: async () => ({
      buildThreadExportFiles,
      parseGitExportPrepareResult,
      finalizeGitExportHead: options.finalizeGitExportHeadImpl ?? finalizeGitExportHead,
    }),
    isMounted: () => mounted,
    getSignedIn: () => signedIn,
    activeThreadIdRef,
    getActiveMode: () => "guided_chat",
    getActiveTopicTitle: () => "Git Topic",
    getMessages: () => [{ id: "m1", role: "user", text: "Hello", createdAtMs: 100 }],
    getLearningMap: () => EMPTY_MAP,
    setPreparingGitSnapshot: track("setPreparingGitSnapshot", (next) => {
      preparingGitSnapshot = next;
    }),
    setGitSnapshot: (updater) => {
      if (!mounted) stateCallsAfterUnmount.push("setGitSnapshot");
      gitSnapshot = typeof updater === "function" ? updater(gitSnapshot) : updater;
    },
    setFinalizingGitHead: track("setFinalizingGitHead", (next) => {
      finalizingGitHead = next;
    }),
    setGitFinalizeError: track("setGitFinalizeError", (next) => {
      gitFinalizeError = next;
    }),
    onRequestId: track("onRequestId", (next) => {
      lastRequestId = next;
    }),
    onWorkspaceError: track("onWorkspaceError", (next) => {
      workspaceError = next;
    }),
  };

  const controller = createGitSnapshotController(deps);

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
      preparingGitSnapshot,
      gitSnapshot,
      finalizingGitHead,
      gitFinalizeError,
      lastRequestId,
      workspaceError,
      stateCallsAfterUnmount,
    }),
  };
}

describe("finalizeGitExportHead and createGitSnapshotController", () => {
  it("forwards optional AbortSignal from finalizeGitExportHead to fetch", async () => {
    const controller = new AbortController();
    let capturedSignal: AbortSignal | null | undefined;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      capturedSignal = init?.signal;
      return new Response(
        JSON.stringify(
          makeEnvelope({ repoName: "repo-1", headSha: "abcdef1", status: "finalized" }),
        ),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    try {
      const res = await finalizeGitExportHead(
        "thr_1",
        { repoName: "repo-1", headSha: "abcdef1", contentSha256: "sha256" },
        controller.signal,
      );
      expect(res.ok).toBe(true);
      expect(capturedSignal).toBe(controller.signal);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("enforces same-tick synchronous locks on prepare and finalize", async () => {
    const prepareDeferred = createDeferred<ApiResult<never>>();
    const finalizeDeferred = createDeferred<ApiResult<GitExportHeadData>>();
    let prepareCalls = 0;
    let finalizeCalls = 0;

    const h = createGitHarness({
      apiFetchImpl: (async () => {
        prepareCalls += 1;
        return prepareDeferred.promise;
      }) as unknown as typeof import("../../src/client/api.js").apiFetch,
      finalizeGitExportHeadImpl: async () => {
        finalizeCalls += 1;
        return finalizeDeferred.promise;
      },
    });

    const p1 = h.controller.handlePrepareGitSnapshot();
    const p2 = h.controller.handlePrepareGitSnapshot();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(prepareCalls).toBe(1);

    prepareDeferred.resolve({
      ok: true,
      status: 200,
      envelope: makeEnvelope({
        changed: true,
        repoName: "repo-1",
        branch: "main",
        contentSha256: "sha_1",
        expiresAt: 1_800_000_000_000,
      }),
    } as ApiResult<never>);
    await Promise.all([p1, p2]);
    expect(h.getState().gitSnapshot?.kind).toBe("prepared");

    const f1 = h.controller.handleFinalizeGitHead("1234567");
    const f2 = h.controller.handleFinalizeGitHead("1234567");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(finalizeCalls).toBe(1);

    finalizeDeferred.resolve({
      ok: true,
      status: 200,
      envelope: makeEnvelope({ repoName: "repo-1", headSha: "1234567", status: "finalized" }),
    });
    expect(await f1).toBe(true);
    expect(await f2).toBe(false);
    const finalSnapshot = h.getState().gitSnapshot;
    expect(finalSnapshot?.kind === "prepared" ? finalSnapshot.finalizedHeadSha : null).toBe(
      "1234567",
    );
  });

  it("aborts in-flight prepare and finalize on unmount and guards finally blocks against post-unmount updates", async () => {
    const prepareDeferred = createDeferred<ApiResult<never>>();
    const finalizeDeferred = createDeferred<ApiResult<GitExportHeadData>>();
    let prepareSignal: AbortSignal | null | undefined;
    let finalizeSignal: AbortSignal | null | undefined;

    // 1. Prepare aborted on unmount -> zero post-unmount state updates.
    const hPrepare = createGitHarness({
      apiFetchImpl: (async (_path: string, _parser: unknown, init?: RequestInit) => {
        prepareSignal = init?.signal;
        return prepareDeferred.promise;
      }) as unknown as typeof import("../../src/client/api.js").apiFetch,
    });

    const prepPromise = hPrepare.controller.handlePrepareGitSnapshot();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(prepareSignal?.aborted).toBe(false);

    hPrepare.unmount();
    expect(prepareSignal?.aborted).toBe(true);
    prepareDeferred.reject(new DOMException("Aborted", "AbortError"));
    await prepPromise;
    expect(hPrepare.getState().stateCallsAfterUnmount).toEqual([]);

    // 2. Finalize aborted on unmount -> zero post-unmount state updates.
    const hFinalize = createGitHarness({
      apiFetchImpl: (async () => ({
        ok: true,
        status: 200,
        envelope: makeEnvelope({
          changed: true,
          repoName: "repo-1",
          branch: "main",
          contentSha256: "sha_1",
          expiresAt: 1_800_000_000_000,
        }),
      }) as ApiResult<never>) as unknown as typeof import("../../src/client/api.js").apiFetch,
      finalizeGitExportHeadImpl: async (_threadId, _payload, signal) => {
        finalizeSignal = signal;
        return finalizeDeferred.promise;
      },
    });

    await hFinalize.controller.handlePrepareGitSnapshot();
    const finPromise = hFinalize.controller.handleFinalizeGitHead("deadbeef");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(finalizeSignal?.aborted).toBe(false);

    hFinalize.unmount();
    expect(finalizeSignal?.aborted).toBe(true);
    finalizeDeferred.resolve({
      ok: true,
      status: 200,
      envelope: makeEnvelope({ repoName: "repo-1", headSha: "deadbeef", status: "finalized" }),
    });
    expect(await finPromise).toBe(false);
    expect(hFinalize.getState().stateCallsAfterUnmount).toEqual([]);
  });

  it("aborts in-flight finalize on clearGitSnapshot and discards stale responses after thread switch", async () => {
    const finalizeDeferred = createDeferred<ApiResult<GitExportHeadData>>();
    let finalizeSignal: AbortSignal | null | undefined;

    const h = createGitHarness({
      apiFetchImpl: (async () => ({
        ok: true,
        status: 200,
        envelope: makeEnvelope({
          changed: true,
          repoName: "repo-1",
          branch: "main",
          contentSha256: "sha_1",
          expiresAt: 1_800_000_000_000,
        }),
      }) as ApiResult<never>) as unknown as typeof import("../../src/client/api.js").apiFetch,
      finalizeGitExportHeadImpl: async (_threadId, _payload, signal) => {
        finalizeSignal = signal;
        return finalizeDeferred.promise;
      },
    });

    await h.controller.handlePrepareGitSnapshot();
    const finPromise = h.controller.handleFinalizeGitHead("cafe123");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(finalizeSignal?.aborted).toBe(false);

    // Switching threads triggers clearGitSnapshot().
    h.activeThreadIdRef.current = "thr_2";
    h.controller.clearGitSnapshot();
    expect(finalizeSignal?.aborted).toBe(true);
    expect(h.getState().gitSnapshot).toBeNull();
    expect(h.getState().finalizingGitHead).toBe(false);

    finalizeDeferred.resolve({
      ok: true,
      status: 200,
      envelope: makeEnvelope({ repoName: "repo-1", headSha: "cafe123", status: "finalized" }),
    });
    expect(await finPromise).toBe(false);
    expect(h.getState().gitSnapshot).toBeNull();
  });
});
