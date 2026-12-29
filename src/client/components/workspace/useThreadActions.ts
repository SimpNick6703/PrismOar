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
import type { CreditsSummary, ThreadCompactionSummary, ThreadSummary } from "./parsers.js";
import {
  createCreditsRefresher,
  createThreadActionsController,
  type ThreadActionsController,
  type ThreadActionsControllerDeps,
} from "./thread-actions-controller.js";
import {
  PENDING_THREAD_LOCK_KEY,
  useTurnSubmission,
  type StreamingReplyStore,
} from "./useTurnSubmission.js";
import type { WorkspacePrefetch } from "./workspace-prefetch.js";

export {
  createCreditsRefresher,
  createThreadActionsController,
  type ThreadActionsController,
  type ThreadActionsControllerDeps,
};

export interface UseThreadActionsParams {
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
  readonly threads?: readonly ThreadSummary[] | undefined;
  readonly workspacePrefetch?: WorkspacePrefetch | null | undefined;
  readonly onThreadsLoaded?: ((threads: readonly ThreadSummary[]) => void) | undefined;
  readonly setThreads: Dispatch<SetStateAction<readonly ThreadSummary[]>>;
  readonly setActiveThreadId: (next: string | null) => void;
  readonly setUsingStarterPreview: (next: boolean) => void;
  readonly setActiveTopicTitle: (next: string) => void;
  readonly setSelectedNodeId: (next: string) => void;
  readonly setMessages: Dispatch<SetStateAction<readonly WorkspaceMessage[]>>;
  readonly setLastRequestId: (next: string | null) => void;
  readonly setExportStatus: (next: string | null) => void;
  readonly setWorkspaceError: (next: string | null) => void;
  readonly setCredits: (next: CreditsSummary | null) => void;
  readonly requestViewReset: () => void;
  readonly requestComposerText: (text: string) => void;
  readonly clearGitSnapshot: () => void;
}

export interface UseThreadActionsResult {
  readonly sending: boolean;
  readonly sendingThreadIds: ReadonlySet<string>;
  readonly streamingReplyStore: StreamingReplyStore;
  readonly streamingMessageId: string | null;
  readonly streamStatusMessage: string | null;
  readonly renaming: boolean;
  readonly renameError: string | null;
  readonly deletingThread: boolean;
  readonly deleteThreadError: string | null;
  readonly importing: boolean;
  readonly searchNote: string | null;
  readonly activeCompaction: ThreadCompactionSummary | null;
  readonly hasMoreMessages: boolean;
  readonly loadingEarlier: boolean;
  readonly resetThreadLocalState: () => void;
  readonly handleOpenThread: (threadId: string) => Promise<boolean>;
  readonly handleLoadEarlierMessages: () => Promise<void>;
  readonly handleSubmitMessage: (trimmed: string) => Promise<boolean>;
  readonly handleSearchTranscript: (query: string) => Promise<void>;
  readonly handleRenameThread: (rawTitle: string) => Promise<boolean>;
  readonly handleDeleteThread: () => Promise<boolean>;
  readonly handleImportJsonFile: (file: File) => Promise<void>;
}

/**
 * Thin React hook adapter around `createThreadActionsController` and
 * `useTurnSubmission` with mount tracking and automatic abort/cleanup on unmount.
 */
export function useThreadActions(params: UseThreadActionsParams): UseThreadActionsResult {
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [deletingThread, setDeletingThread] = useState(false);
  const [deleteThreadError, setDeleteThreadError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [searchNote, setSearchNote] = useState<string | null>(null);
  const [activeCompaction, setActiveCompaction] = useState<ThreadCompactionSummary | null>(null);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);

  const mountedRef = useRef(true);
  const paramsRef = useRef<UseThreadActionsParams>(params);
  paramsRef.current = params;

  const refreshCreditsRef = useRef<(() => Promise<void>) | null>(null);
  if (refreshCreditsRef.current === null) {
    refreshCreditsRef.current = createCreditsRefresher({
      isMounted: () => mountedRef.current,
      onCredits: (next) => paramsRef.current.setCredits(next),
    });
  }

  const turn = useTurnSubmission({
    mountedRef,
    signedIn: params.signedIn,
    activeBundle: params.activeBundle,
    activeThreadIdRef: params.activeThreadIdRef,
    activeTopicTitle: params.activeTopicTitle,
    learningMap: params.learningMap,
    models: params.models,
    selectedModel: params.selectedModel,
    reasoningEffort: params.reasoningEffort,
    attachmentContext: params.attachmentContext,
    onConsumeAttachment: params.onConsumeAttachment,
    selectedNodeId: params.selectedNodeId,
    setThreads: params.setThreads,
    setActiveThreadId: params.setActiveThreadId,
    setActiveTopicTitle: params.setActiveTopicTitle,
    setMessages: params.setMessages,
    setLastRequestId: params.setLastRequestId,
    setExportStatus: params.setExportStatus,
    setWorkspaceError: params.setWorkspaceError,
    onRefreshCredits: () => {
      void refreshCreditsRef.current?.();
    },
  });

  const turnRef = useRef(turn);
  turnRef.current = turn;

  const controllerRef = useRef<ThreadActionsController | null>(null);
  const getController = useCallback((): ThreadActionsController => {
    if (controllerRef.current === null) {
      controllerRef.current = createThreadActionsController({
        isMounted: () => mountedRef.current,
        getSignedIn: () => paramsRef.current.signedIn,
        activeThreadIdRef: paramsRef.current.activeThreadIdRef,
        getThreads: () => paramsRef.current.threads ?? [],
        getWorkspacePrefetch: () => paramsRef.current.workspacePrefetch ?? null,
        onThreadsLoaded: (next) => paramsRef.current.onThreadsLoaded?.(next),
        setThreads: (updater) => paramsRef.current.setThreads(updater),
        setActiveThreadId: (next) => paramsRef.current.setActiveThreadId(next),
        setUsingStarterPreview: (next) => paramsRef.current.setUsingStarterPreview(next),
        setActiveTopicTitle: (next) => paramsRef.current.setActiveTopicTitle(next),
        setSelectedNodeId: (next) => paramsRef.current.setSelectedNodeId(next),
        setMessages: (updater) => paramsRef.current.setMessages(updater),
        setLastRequestId: (next) => paramsRef.current.setLastRequestId(next),
        setExportStatus: (next) => paramsRef.current.setExportStatus(next),
        setWorkspaceError: (next) => paramsRef.current.setWorkspaceError(next),
        setRenaming,
        setRenameError,
        setDeletingThread,
        setDeleteThreadError,
        setImporting,
        setSearchNote,
        setActiveCompaction,
        setHasMoreMessages,
        setLoadingEarlier,
        requestViewReset: () => paramsRef.current.requestViewReset(),
        requestComposerText: (text) => paramsRef.current.requestComposerText(text),
        clearGitSnapshot: () => paramsRef.current.clearGitSnapshot(),
        abortThreadTurn: (threadId) => turnRef.current.abortThreadTurn(threadId),
        abortAllTurns: () => turnRef.current.abortAllTurns(),
        resetStreamUiState: () => turnRef.current.resetStreamUiState(),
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

  const sending = turn.sendingThreadIds.has(
    params.activeThreadIdRef.current ?? PENDING_THREAD_LOCK_KEY,
  );

  const resetThreadLocalState = useCallback((): void => {
    getController().resetThreadLocalState();
  }, [getController]);

  const handleOpenThread = useCallback(
    (threadId: string): Promise<boolean> => getController().handleOpenThread(threadId),
    [getController],
  );

  const handleLoadEarlierMessages = useCallback(
    (): Promise<void> => getController().handleLoadEarlierMessages(),
    [getController],
  );

  const handleSearchTranscript = useCallback(
    (query: string): Promise<void> => getController().handleSearchTranscript(query),
    [getController],
  );

  const handleRenameThread = useCallback(
    (rawTitle: string): Promise<boolean> => getController().handleRenameThread(rawTitle),
    [getController],
  );

  const handleDeleteThread = useCallback(
    (): Promise<boolean> => getController().handleDeleteThread(),
    [getController],
  );

  const handleImportJsonFile = useCallback(
    (file: File): Promise<void> => getController().handleImportJsonFile(file),
    [getController],
  );

  return {
    sending,
    sendingThreadIds: turn.sendingThreadIds,
    streamingReplyStore: turn.streamingReplyStore,
    streamingMessageId: turn.streamingMessageId,
    streamStatusMessage: turn.streamStatusMessage,
    renaming,
    renameError,
    deletingThread,
    deleteThreadError,
    importing,
    searchNote,
    activeCompaction,
    hasMoreMessages,
    loadingEarlier,
    resetThreadLocalState,
    handleOpenThread,
    handleLoadEarlierMessages,
    handleSubmitMessage: turn.handleSubmitMessage,
    handleSearchTranscript,
    handleRenameThread,
    handleDeleteThread,
    handleImportJsonFile,
  };
}
