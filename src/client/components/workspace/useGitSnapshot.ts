import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { LearningMap as LearningMapModel } from "../../../shared/learning-map.js";
import { apiFetch } from "../../api.js";
import { formatSubmitError, type WorkspaceMessage } from "../../workspace-state.js";
import type { GitSnapshotState } from "./git-export.js";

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

export interface UseGitSnapshotParams {
  readonly signedIn: boolean;
  readonly activeThreadIdRef: RefObject<string | null>;
  readonly activeMode: string;
  readonly activeTopicTitle: string;
  readonly messages: readonly WorkspaceMessage[];
  readonly learningMap: LearningMapModel;
  readonly onRequestId: (requestId: string | null) => void;
  readonly onWorkspaceError: (message: string | null) => void;
}

export interface UseGitSnapshotResult {
  readonly preparingGitSnapshot: boolean;
  readonly gitSnapshot: GitSnapshotState | null;
  readonly finalizingGitHead: boolean;
  readonly gitFinalizeError: string | null;
  readonly clearGitSnapshot: () => void;
  readonly handlePrepareGitSnapshot: () => Promise<void>;
  readonly handleFinalizeGitHead: (headSha: string) => Promise<boolean>;
}

/**
 * Manages Git snapshot preparation and HEAD finalization with dynamic
 * `./git-export.js` loading, AbortController cleanup, monotonic request tokens,
 * and strict thread-ID binding so stale responses never leak across threads.
 */
export function useGitSnapshot({
  signedIn,
  activeThreadIdRef,
  activeMode,
  activeTopicTitle,
  messages,
  learningMap,
  onRequestId,
  onWorkspaceError,
}: UseGitSnapshotParams): UseGitSnapshotResult {
  const [preparingGitSnapshot, setPreparingGitSnapshot] = useState(false);
  const [gitSnapshot, setGitSnapshot] = useState<GitSnapshotState | null>(null);
  const [finalizingGitHead, setFinalizingGitHead] = useState(false);
  const [gitFinalizeError, setGitFinalizeError] = useState<string | null>(null);

  const prepareAbortRef = useRef<AbortController | null>(null);
  const prepareSeqRef = useRef(0);
  const finalizeSeqRef = useRef(0);

  const clearGitSnapshot = useCallback((): void => {
    prepareSeqRef.current += 1;
    finalizeSeqRef.current += 1;
    prepareAbortRef.current?.abort();
    prepareAbortRef.current = null;
    setGitSnapshot(null);
    setGitFinalizeError(null);
    setPreparingGitSnapshot(false);
    setFinalizingGitHead(false);
  }, []);

  useEffect(() => {
    return () => {
      prepareAbortRef.current?.abort();
      prepareAbortRef.current = null;
    };
  }, []);

  const handlePrepareGitSnapshot = useCallback(async (): Promise<void> => {
    const targetThreadId = activeThreadIdRef.current;
    if (!signedIn || targetThreadId === null || preparingGitSnapshot) {
      return;
    }
    prepareAbortRef.current?.abort();
    const controller = new AbortController();
    prepareAbortRef.current = controller;
    const seq = ++prepareSeqRef.current;

    setPreparingGitSnapshot(true);
    setGitFinalizeError(null);
    onWorkspaceError(null);
    try {
      const { buildThreadExportFiles, parseGitExportPrepareResult } = await import(
        "./git-export.js"
      );
      if (
        controller.signal.aborted ||
        seq !== prepareSeqRef.current ||
        activeThreadIdRef.current !== targetThreadId
      ) {
        return;
      }
      const files = buildThreadExportFiles({
        topicTitle: activeTopicTitle,
        mode: activeMode,
        messages,
        learningMap,
      });
      const res = await apiFetch(
        `/api/threads/${encodeURIComponent(targetThreadId)}/export-git/prepare`,
        parseGitExportPrepareResult,
        {
          method: "POST",
          body: JSON.stringify({ files }),
          signal: controller.signal,
        },
      );
      if (
        controller.signal.aborted ||
        seq !== prepareSeqRef.current ||
        activeThreadIdRef.current !== targetThreadId
      ) {
        return;
      }
      onRequestId(res.envelope?.requestId ?? null);
      if (res.ok && res.envelope?.data) {
        const data = res.envelope.data;
        if (!data.changed) {
          setGitSnapshot({
            kind: "unchanged",
            threadId: targetThreadId,
            contentSha256: data.contentSha256,
          });
        } else {
          setGitSnapshot({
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
        setGitSnapshot({
          kind: "error",
          threadId: targetThreadId,
          responseCode: res.envelope?.responseCode ?? null,
          message: res.envelope?.message ?? "Could not prepare Git snapshot.",
        });
      }
    } catch (err: unknown) {
      if (
        controller.signal.aborted ||
        seq !== prepareSeqRef.current ||
        activeThreadIdRef.current !== targetThreadId
      ) {
        return;
      }
      setGitSnapshot({
        kind: "error",
        threadId: targetThreadId,
        responseCode: null,
        message: formatSubmitError(err, "Network error while preparing Git snapshot."),
      });
    } finally {
      if (seq === prepareSeqRef.current) {
        setPreparingGitSnapshot(false);
      }
    }
  }, [
    activeMode,
    activeThreadIdRef,
    activeTopicTitle,
    learningMap,
    messages,
    onRequestId,
    onWorkspaceError,
    preparingGitSnapshot,
    signedIn,
  ]);

  const handleFinalizeGitHead = useCallback(
    async (headSha: string): Promise<boolean> => {
      const targetThreadId = activeThreadIdRef.current;
      if (
        !signedIn ||
        finalizingGitHead ||
        !canFinalizeGitSnapshotForThread(gitSnapshot, targetThreadId)
      ) {
        return false;
      }
      const snapshot = gitSnapshot;
      const seq = ++finalizeSeqRef.current;
      setFinalizingGitHead(true);
      setGitFinalizeError(null);
      try {
        const { finalizeGitExportHead } = await import("./git-export.js");
        if (seq !== finalizeSeqRef.current || activeThreadIdRef.current !== snapshot.threadId) {
          return false;
        }
        const res = await finalizeGitExportHead(snapshot.threadId, {
          repoName: snapshot.repoName,
          headSha,
          contentSha256: snapshot.contentSha256,
        });
        if (seq !== finalizeSeqRef.current || activeThreadIdRef.current !== snapshot.threadId) {
          return false;
        }
        onRequestId(res.envelope?.requestId ?? null);
        if (res.ok && res.envelope?.data) {
          const confirmedSha = res.envelope.data.headSha;
          setGitSnapshot((prev) =>
            prev !== null && prev.kind === "prepared" && prev.threadId === snapshot.threadId
              ? { ...prev, finalizedHeadSha: confirmedSha }
              : prev,
          );
          return true;
        }
        setGitFinalizeError(res.envelope?.message ?? "Could not finalize commit SHA.");
        return false;
      } catch (err: unknown) {
        if (seq !== finalizeSeqRef.current || activeThreadIdRef.current !== snapshot.threadId) {
          return false;
        }
        setGitFinalizeError(formatSubmitError(err, "Network error while finalizing commit SHA."));
        return false;
      } finally {
        if (seq === finalizeSeqRef.current) {
          setFinalizingGitHead(false);
        }
      }
    },
    [activeThreadIdRef, finalizingGitHead, gitSnapshot, onRequestId, signedIn],
  );

  return {
    preparingGitSnapshot,
    gitSnapshot,
    finalizingGitHead,
    gitFinalizeError,
    clearGitSnapshot,
    handlePrepareGitSnapshot,
    handleFinalizeGitHead,
  };
}
