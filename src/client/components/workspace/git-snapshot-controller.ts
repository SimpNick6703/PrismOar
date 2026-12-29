import type { Dispatch, RefObject, SetStateAction } from "react";
import type { LearningMap as LearningMapModel } from "../../../shared/learning-map.js";
import { apiFetch, isAbortError, type ApiResult } from "../../api.js";
import { formatSubmitError, type WorkspaceMessage } from "../../workspace-state.js";
import type {
  GitExportFile,
  GitExportHeadData,
  GitExportPrepareData,
  GitSnapshotState,
} from "./git-export.js";

/**
 * Verifies that a prepared Git snapshot still belongs to the currently active thread
 * before allowing HEAD finalization.
 */
export function canFinalizeGitSnapshotForThread(
  snapshot: GitSnapshotState | null,
  activeThreadId: string | null,
): snapshot is Extract<GitSnapshotState, { readonly kind: "prepared" }> {
  return (
    activeThreadId !== null &&
    snapshot !== null &&
    snapshot.kind === "prepared" &&
    snapshot.threadId === activeThreadId
  );
}

export interface GitExportModuleApi {
  readonly buildThreadExportFiles: (params: {
    readonly topicTitle: string;
    readonly mode: string;
    readonly messages: readonly WorkspaceMessage[];
    readonly learningMap: LearningMapModel;
  }) => readonly GitExportFile[];
  readonly parseGitExportPrepareResult: (value: unknown) => GitExportPrepareData | null;
  readonly finalizeGitExportHead: (
    threadId: string,
    payload: {
      readonly repoName: string;
      readonly headSha: string;
      readonly contentSha256: string;
    },
    signal?: AbortSignal,
  ) => Promise<ApiResult<GitExportHeadData>>;
}

export interface GitSnapshotControllerDeps {
  readonly apiFetchImpl?: typeof apiFetch | undefined;
  readonly loadGitExportImpl?: (() => Promise<GitExportModuleApi>) | undefined;
  readonly isMounted: () => boolean;
  readonly getSignedIn: () => boolean;
  readonly activeThreadIdRef: RefObject<string | null>;
  readonly getActiveMode: () => string;
  readonly getActiveTopicTitle: () => string;
  readonly getMessages: () => readonly WorkspaceMessage[];
  readonly getLearningMap: () => LearningMapModel;
  readonly setPreparingGitSnapshot: (next: boolean) => void;
  readonly setGitSnapshot: Dispatch<SetStateAction<GitSnapshotState | null>>;
  readonly setFinalizingGitHead: (next: boolean) => void;
  readonly setGitFinalizeError: (next: string | null) => void;
  readonly onRequestId: (requestId: string | null) => void;
  readonly onWorkspaceError: (message: string | null) => void;
}

export interface GitSnapshotController {
  readonly clearGitSnapshot: () => void;
  readonly dispose: () => void;
  readonly handlePrepareGitSnapshot: () => Promise<void>;
  readonly handleFinalizeGitHead: (headSha: string) => Promise<boolean>;
}

/**
 * Pure controller managing Git snapshot preparation and HEAD finalization with
 * synchronous closure locks, monotonic sequence tokens, AbortController cleanup
 * for both prepare and finalize flows, and mount-safe state transitions.
 */
export function createGitSnapshotController(
  deps: GitSnapshotControllerDeps,
): GitSnapshotController {
  const fetchApi = deps.apiFetchImpl ?? apiFetch;
  const loadGitExport = deps.loadGitExportImpl ?? ((): Promise<GitExportModuleApi> => import("./git-export.js"));

  let prepareAbort: AbortController | null = null;
  let finalizeAbort: AbortController | null = null;
  let prepareSeq = 0;
  let finalizeSeq = 0;
  let preparingLock = false;
  let finalizingLock = false;
  let currentSnapshot: GitSnapshotState | null = null;

  function applySnapshot(next: GitSnapshotState | null): void {
    currentSnapshot = next;
    deps.setGitSnapshot(next);
  }

  function abortAndResetControllers(): void {
    prepareSeq += 1;
    finalizeSeq += 1;
    prepareAbort?.abort();
    prepareAbort = null;
    finalizeAbort?.abort();
    finalizeAbort = null;
    preparingLock = false;
    finalizingLock = false;
    currentSnapshot = null;
  }

  function clearGitSnapshot(): void {
    abortAndResetControllers();
    if (!deps.isMounted()) {
      return;
    }
    deps.setGitSnapshot(null);
    deps.setGitFinalizeError(null);
    deps.setPreparingGitSnapshot(false);
    deps.setFinalizingGitHead(false);
  }

  function dispose(): void {
    abortAndResetControllers();
  }

  async function handlePrepareGitSnapshot(): Promise<void> {
    const targetThreadId = deps.activeThreadIdRef.current;
    if (!deps.getSignedIn() || targetThreadId === null || preparingLock) {
      return;
    }
    preparingLock = true;
    prepareAbort?.abort();
    const controller = new AbortController();
    prepareAbort = controller;
    const seq = ++prepareSeq;

    const isStale = (): boolean =>
      !deps.isMounted() ||
      controller.signal.aborted ||
      seq !== prepareSeq ||
      deps.activeThreadIdRef.current !== targetThreadId;

    deps.setPreparingGitSnapshot(true);
    deps.setGitFinalizeError(null);
    deps.onWorkspaceError(null);

    try {
      const { buildThreadExportFiles, parseGitExportPrepareResult } = await loadGitExport();
      if (isStale()) {
        return;
      }
      const files = buildThreadExportFiles({
        topicTitle: deps.getActiveTopicTitle(),
        mode: deps.getActiveMode(),
        messages: deps.getMessages(),
        learningMap: deps.getLearningMap(),
      });
      const res = await fetchApi(
        `/api/threads/${encodeURIComponent(targetThreadId)}/export-git/prepare`,
        parseGitExportPrepareResult,
        {
          method: "POST",
          body: JSON.stringify({ files }),
          signal: controller.signal,
        },
      );
      if (isStale()) {
        return;
      }
      deps.onRequestId(res.envelope?.requestId ?? null);
      if (res.ok && res.envelope?.data) {
        const data = res.envelope.data;
        if (!data.changed) {
          applySnapshot({
            kind: "unchanged",
            threadId: targetThreadId,
            contentSha256: data.contentSha256,
          });
        } else {
          applySnapshot({
            kind: "prepared",
            threadId: targetThreadId,
            repoName: data.repoName,
            branch: data.branch,
            contentSha256: data.contentSha256,
            expiresAt: data.expiresAt,
            finalizedHeadSha: data.headSha ?? null,
            ...(data.remoteUrl !== undefined ? { remoteUrl: data.remoteUrl } : {}),
            ...(data.cloneToken !== undefined ? { cloneToken: data.cloneToken } : {}),
          });
        }
      } else {
        applySnapshot({
          kind: "error",
          threadId: targetThreadId,
          responseCode: res.envelope?.responseCode ?? null,
          message: res.envelope?.message ?? "Could not prepare Git snapshot.",
        });
      }
    } catch (err: unknown) {
      if (isStale() || isAbortError(err, controller.signal)) {
        return;
      }
      applySnapshot({
        kind: "error",
        threadId: targetThreadId,
        responseCode: null,
        message: formatSubmitError(err, "Network error while preparing Git snapshot."),
      });
    } finally {
      if (prepareAbort === controller) {
        prepareAbort = null;
      }
      if (seq === prepareSeq) {
        preparingLock = false;
        if (deps.isMounted()) {
          deps.setPreparingGitSnapshot(false);
        }
      }
    }
  }

  async function handleFinalizeGitHead(headSha: string): Promise<boolean> {
    const targetThreadId = deps.activeThreadIdRef.current;
    const snapshot = currentSnapshot;
    if (
      !deps.getSignedIn() ||
      finalizingLock ||
      !canFinalizeGitSnapshotForThread(snapshot, targetThreadId)
    ) {
      return false;
    }
    finalizingLock = true;
    finalizeAbort?.abort();
    const controller = new AbortController();
    finalizeAbort = controller;
    const seq = ++finalizeSeq;

    const isStale = (): boolean =>
      !deps.isMounted() ||
      controller.signal.aborted ||
      seq !== finalizeSeq ||
      deps.activeThreadIdRef.current !== snapshot.threadId;

    deps.setFinalizingGitHead(true);
    deps.setGitFinalizeError(null);

    try {
      const { finalizeGitExportHead } = await loadGitExport();
      if (isStale()) {
        return false;
      }
      const res = await finalizeGitExportHead(
        snapshot.threadId,
        {
          repoName: snapshot.repoName,
          headSha,
          contentSha256: snapshot.contentSha256,
        },
        controller.signal,
      );
      if (isStale()) {
        return false;
      }
      deps.onRequestId(res.envelope?.requestId ?? null);
      if (res.ok && res.envelope?.data) {
        const confirmedSha = res.envelope.data.headSha;
        if (
          currentSnapshot !== null &&
          currentSnapshot.kind === "prepared" &&
          currentSnapshot.threadId === snapshot.threadId &&
          currentSnapshot.contentSha256 === snapshot.contentSha256
        ) {
          currentSnapshot = { ...currentSnapshot, finalizedHeadSha: confirmedSha };
        }
        deps.setGitSnapshot((prev) =>
          prev !== null &&
          prev.kind === "prepared" &&
          prev.threadId === snapshot.threadId &&
          prev.contentSha256 === snapshot.contentSha256
            ? { ...prev, finalizedHeadSha: confirmedSha }
            : prev,
        );
        return true;
      }
      deps.setGitFinalizeError(res.envelope?.message ?? "Could not finalize commit SHA.");
      return false;
    } catch (err: unknown) {
      if (isStale() || isAbortError(err, controller.signal)) {
        return false;
      }
      deps.setGitFinalizeError(
        formatSubmitError(err, "Network error while finalizing commit SHA."),
      );
      return false;
    } finally {
      if (finalizeAbort === controller) {
        finalizeAbort = null;
      }
      if (seq === finalizeSeq) {
        finalizingLock = false;
        if (deps.isMounted()) {
          deps.setFinalizingGitHead(false);
        }
      }
    }
  }

  return {
    clearGitSnapshot,
    dispose,
    handlePrepareGitSnapshot,
    handleFinalizeGitHead,
  };
}
