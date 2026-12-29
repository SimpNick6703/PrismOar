import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { LearningMap as LearningMapModel } from "../../../shared/learning-map.js";
import type { WorkspaceMessage } from "../../workspace-state.js";
import type { GitSnapshotState } from "./git-export.js";
import {
  canFinalizeGitSnapshotForThread,
  createGitSnapshotController,
  type GitSnapshotController,
  type GitSnapshotControllerDeps,
} from "./git-snapshot-controller.js";

export {
  canFinalizeGitSnapshotForThread,
  createGitSnapshotController,
  type GitSnapshotController,
  type GitSnapshotControllerDeps,
};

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
 * Thin React hook adapter around `createGitSnapshotController` with mount
 * tracking and automatic abort/cleanup on unmount.
 */
export function useGitSnapshot(params: UseGitSnapshotParams): UseGitSnapshotResult {
  const [preparingGitSnapshot, setPreparingGitSnapshot] = useState(false);
  const [gitSnapshot, setGitSnapshot] = useState<GitSnapshotState | null>(null);
  const [finalizingGitHead, setFinalizingGitHead] = useState(false);
  const [gitFinalizeError, setGitFinalizeError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const paramsRef = useRef<UseGitSnapshotParams>(params);
  paramsRef.current = params;

  const controllerRef = useRef<GitSnapshotController | null>(null);
  const getController = useCallback((): GitSnapshotController => {
    if (controllerRef.current === null) {
      controllerRef.current = createGitSnapshotController({
        isMounted: () => mountedRef.current,
        getSignedIn: () => paramsRef.current.signedIn,
        activeThreadIdRef: paramsRef.current.activeThreadIdRef,
        getActiveMode: () => paramsRef.current.activeMode,
        getActiveTopicTitle: () => paramsRef.current.activeTopicTitle,
        getMessages: () => paramsRef.current.messages,
        getLearningMap: () => paramsRef.current.learningMap,
        setPreparingGitSnapshot,
        setGitSnapshot,
        setFinalizingGitHead,
        setGitFinalizeError,
        onRequestId: (requestId) => paramsRef.current.onRequestId(requestId),
        onWorkspaceError: (message) => paramsRef.current.onWorkspaceError(message),
      });
    }
    return controllerRef.current;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      controllerRef.current?.dispose();
    };
  }, []);

  const clearGitSnapshot = useCallback((): void => {
    getController().clearGitSnapshot();
  }, [getController]);

  const handlePrepareGitSnapshot = useCallback(
    (): Promise<void> => getController().handlePrepareGitSnapshot(),
    [getController],
  );

  const handleFinalizeGitHead = useCallback(
    (headSha: string): Promise<boolean> => getController().handleFinalizeGitHead(headSha),
    [getController],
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
