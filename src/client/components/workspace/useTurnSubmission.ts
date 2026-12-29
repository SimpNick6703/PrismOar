import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import type { CartridgeBundle } from "../../../shared/cartridge-schema.js";
import type { LearningMap as LearningMapModel } from "../../../shared/learning-map.js";
import type { ReasoningEffort } from "../../../shared/reasoning.js";
import type { WorkspaceMessage, WorkspaceModelItem } from "../../workspace-state.js";
import type { ThreadSummary } from "./parsers.js";
import {
  createStreamingReplyStore,
  type StreamingReplyStore,
} from "./streaming-reply-store.js";
import {
  createTurnSubmissionController,
  PENDING_THREAD_LOCK_KEY,
  type StreamingReply,
  type TurnSubmissionController,
  type TurnSubmissionControllerDeps,
} from "./turn-submission-controller.js";

export {
  createStreamingReplyStore,
  createTurnSubmissionController,
  PENDING_THREAD_LOCK_KEY,
  type StreamingReply,
  type StreamingReplyStore,
  type TurnSubmissionController,
  type TurnSubmissionControllerDeps,
};

export interface UseTurnSubmissionParams {
  readonly mountedRef: MutableRefObject<boolean>;
  readonly signedIn: boolean;
  readonly activeBundle: CartridgeBundle | null;
  readonly activeThreadIdRef: MutableRefObject<string | null>;
  readonly activeTopicTitle: string;
  readonly learningMap: LearningMapModel;
  readonly models: readonly WorkspaceModelItem[];
  readonly selectedModel: string;
  readonly reasoningEffort?: ReasoningEffort | undefined;
  readonly attachmentContext?: string | null | undefined;
  readonly onConsumeAttachment?: (() => void) | undefined;
  readonly selectedNodeId: string;
  readonly setThreads: Dispatch<SetStateAction<readonly ThreadSummary[]>>;
  readonly setActiveThreadId: (next: string | null) => void;
  readonly setActiveTopicTitle: (next: string) => void;
  readonly setMessages: Dispatch<SetStateAction<readonly WorkspaceMessage[]>>;
  readonly setLastRequestId: (next: string | null) => void;
  readonly setExportStatus: (next: string | null) => void;
  readonly setWorkspaceError: (next: string | null) => void;
  readonly onRefreshCredits: () => void;
}

export interface UseTurnSubmissionResult {
  readonly sendingThreadIds: ReadonlySet<string>;
  readonly streamingReplyStore: StreamingReplyStore;
  readonly streamingMessageId: string | null;
  readonly streamStatusMessage: string | null;
  readonly resetStreamUiState: () => void;
  readonly handleSubmitMessage: (trimmed: string) => Promise<boolean>;
  readonly abortThreadTurn: (threadId: string | null) => void;
  readonly abortAllTurns: () => void;
}

/**
 * React hook wrapper around `createTurnSubmissionController` that exposes
 * per-thread sending state, an external `StreamingReplyStore` for frame-batched
 * SSE deltas, and stable abort/submit handlers.
 */
export function useTurnSubmission(params: UseTurnSubmissionParams): UseTurnSubmissionResult {
  const [sendingThreadIds, setSendingThreadIds] = useState<ReadonlySet<string>>(() => new Set());
  const [streamingMessageId, setStreamingMessageId] = useState<string | null>(null);
  const [streamStatusMessage, setStreamStatusMessage] = useState<string | null>(null);

  const streamingReplyStoreRef = useRef<StreamingReplyStore | null>(null);
  if (streamingReplyStoreRef.current === null) {
    streamingReplyStoreRef.current = createStreamingReplyStore();
  }
  const streamingReplyStore = streamingReplyStoreRef.current;

  const paramsRef = useRef<UseTurnSubmissionParams>(params);
  paramsRef.current = params;

  const controllerRef = useRef<TurnSubmissionController | null>(null);
  const getController = useCallback((): TurnSubmissionController => {
    if (controllerRef.current === null) {
      controllerRef.current = createTurnSubmissionController({
        isMounted: () => paramsRef.current.mountedRef.current,
        getSignedIn: () => paramsRef.current.signedIn,
        getActiveBundle: () => paramsRef.current.activeBundle,
        activeThreadIdRef: paramsRef.current.activeThreadIdRef,
        getActiveTopicTitle: () => paramsRef.current.activeTopicTitle,
        getLearningMap: () => paramsRef.current.learningMap,
        getModels: () => paramsRef.current.models,
        getSelectedModel: () => paramsRef.current.selectedModel,
        getReasoningEffort: () => paramsRef.current.reasoningEffort ?? "default",
        getAttachmentContext: () => paramsRef.current.attachmentContext ?? null,
        onConsumeAttachment: () => paramsRef.current.onConsumeAttachment?.(),
        getSelectedNodeId: () => paramsRef.current.selectedNodeId,
        setThreads: (updater) => paramsRef.current.setThreads(updater),
        setActiveThreadId: (next) => paramsRef.current.setActiveThreadId(next),
        setActiveTopicTitle: (next) => paramsRef.current.setActiveTopicTitle(next),
        setMessages: (updater) => paramsRef.current.setMessages(updater),
        setLastRequestId: (next) => paramsRef.current.setLastRequestId(next),
        setExportStatus: (next) => paramsRef.current.setExportStatus(next),
        setWorkspaceError: (next) => paramsRef.current.setWorkspaceError(next),
        setStreamingReply: streamingReplyStore.set,
        setStreamingMessageId,
        setStreamStatusMessage,
        onSendingThreadIdsChange: setSendingThreadIds,
        onRefreshCredits: () => paramsRef.current.onRefreshCredits(),
      });
    }
    return controllerRef.current;
  }, [streamingReplyStore]);

  useEffect(() => {
    return () => {
      streamingReplyStore.set(null);
    };
  }, [streamingReplyStore]);

  const resetStreamUiState = useCallback((): void => {
    controllerRef.current?.cancelPendingStreamFlush();
    streamingReplyStore.set(null);
    setStreamingMessageId(null);
    setStreamStatusMessage(null);
  }, [streamingReplyStore]);

  const handleSubmitMessage = useCallback(
    (trimmed: string): Promise<boolean> => getController().submitMessage(trimmed),
    [getController],
  );

  const abortThreadTurn = useCallback((threadId: string | null): void => {
    controllerRef.current?.abortThreadTurn(threadId);
  }, []);

  const abortAllTurns = useCallback((): void => {
    controllerRef.current?.abortAllTurns();
  }, []);

  return {
    sendingThreadIds,
    streamingReplyStore,
    streamingMessageId,
    streamStatusMessage,
    resetStreamUiState,
    handleSubmitMessage,
    abortThreadTurn,
    abortAllTurns,
  };
}
