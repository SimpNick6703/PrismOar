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
import { apiFetch } from "../../api.js";
import {
  formatSubmitError,
  type WorkspaceMessage,
  type WorkspaceModelItem,
} from "../../workspace-state.js";
import {
  normalizeThreadImportPayload,
  parseCreditsSummary,
  parseThreadDeletedResult,
  parseThreadDetail,
  parseThreadImportResult,
  parseThreadSummaries,
  parseThreadUpdatedResult,
  parseTranscriptSearchHits,
  type CreditsSummary,
  type ThreadCompactionSummary,
  type ThreadSummary,
} from "./parsers.js";
import {
  PENDING_THREAD_LOCK_KEY,
  useTurnSubmission,
  type StreamingReply,
} from "./useTurnSubmission.js";
import type { WorkspacePrefetch } from "./workspace-prefetch.js";

/**
 * Creates a non-blocking, error-isolated credits refresher guarded by a
 * monotonic request counter and mount flag so slow or failed responses never
 * overwrite newer state or propagate rejections to callers.
 */
export function createCreditsRefresher(deps: {
  readonly apiFetchImpl?: typeof apiFetch;
  readonly isMounted: () => boolean;
  readonly onCredits: (next: CreditsSummary) => void;
}): () => Promise<void> {
  const fetchApi = deps.apiFetchImpl ?? apiFetch;
  let seq = 0;
  return async (): Promise<void> => {
    const token = ++seq;
    try {
      const credRes = await fetchApi("/api/me/credits", parseCreditsSummary);
      if (!deps.isMounted() || token !== seq) return;
      if (credRes.ok && credRes.envelope?.data) {
        deps.onCredits(credRes.envelope.data);
      }
    } catch {
      // Non-blocking background refresh: retain prior credits pill on transient errors.
    }
  };
}

interface ThreadDetailMessageRecord {
  readonly id: string;
  readonly role: string;
  readonly contentText: string;
  readonly createdAt: number;
}

function toWorkspaceMessages(messages: readonly ThreadDetailMessageRecord[]): WorkspaceMessage[] {
  return messages.map((m) => ({
    id: m.id,
    role: m.role === "user" ? "user" : m.role === "assistant" ? "assistant" : "system",
    text: m.contentText,
    createdAtMs: m.createdAt,
  }));
}

function isAbortDomError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

export interface UseThreadActionsParams {
  readonly signedIn: boolean;
  readonly activeBundle: CartridgeBundle | null;
  readonly activeThreadIdRef: MutableRefObject<string | null>;
  readonly activeTopicTitle: string;
  readonly learningMap: LearningMapModel;
  readonly models: readonly WorkspaceModelItem[];
  readonly selectedModel: string;
  readonly selectedNodeId: string;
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
  readonly streamingReply: StreamingReply | null;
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
  readonly handleOpenThread: (threadId: string) => Promise<void>;
  readonly handleLoadEarlierMessages: () => Promise<void>;
  readonly handleSubmitMessage: (trimmed: string) => Promise<boolean>;
  readonly handleSearchTranscript: (query: string) => Promise<void>;
  readonly handleRenameThread: (rawTitle: string) => Promise<boolean>;
  readonly handleDeleteThread: () => Promise<boolean>;
  readonly handleImportJsonFile: (file: File) => Promise<void>;
}

/**
 * Orchestrates workspace thread CRUD, cursor pagination, turn submission
 * (delegated to `useTurnSubmission`), transcript search, JSON import, and
 * non-blocking credits refresh with AbortController, monotonic sequence tokens,
 * mount guards, and active-thread race guards.
 */
export function useThreadActions(params: UseThreadActionsParams): UseThreadActionsResult {
  const {
    signedIn, activeThreadIdRef, workspacePrefetch, onThreadsLoaded, setThreads,
    setActiveThreadId, setUsingStarterPreview, setActiveTopicTitle, setSelectedNodeId,
    setMessages, setLastRequestId, setExportStatus, setWorkspaceError, setCredits,
    requestViewReset, requestComposerText, clearGitSnapshot,
  } = params;

  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [deletingThread, setDeletingThread] = useState(false);
  const [deleteThreadError, setDeleteThreadError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [searchNote, setSearchNote] = useState<string | null>(null);
  const [activeCompaction, setActiveCompaction] = useState<ThreadCompactionSummary | null>(null);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [nextBeforeCursor, setNextBeforeCursor] = useState<string | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);

  const mountedRef = useRef(true);
  const openAbortRef = useRef<AbortController | null>(null);
  const openSeqRef = useRef(0);
  const earlierAbortRef = useRef<AbortController | null>(null);
  const earlierSeqRef = useRef(0);
  const searchAbortRef = useRef<AbortController | null>(null);
  const searchSeqRef = useRef(0);

  const refreshCreditsRef = useRef<(() => Promise<void>) | null>(null);
  if (refreshCreditsRef.current === null) {
    refreshCreditsRef.current = createCreditsRefresher({
      isMounted: () => mountedRef.current,
      onCredits: (next) => setCredits(next),
    });
  }

  const turn = useTurnSubmission({
    mountedRef,
    signedIn,
    activeBundle: params.activeBundle,
    activeThreadIdRef,
    activeTopicTitle: params.activeTopicTitle,
    learningMap: params.learningMap,
    models: params.models,
    selectedModel: params.selectedModel,
    selectedNodeId: params.selectedNodeId,
    setThreads,
    setActiveThreadId,
    setActiveTopicTitle,
    setMessages,
    setLastRequestId,
    setExportStatus,
    setWorkspaceError,
    onRefreshCredits: () => {
      void refreshCreditsRef.current?.();
    },
  });

  const { abortThreadTurn, abortAllTurns, resetStreamUiState } = turn;
  const sending = turn.sendingThreadIds.has(activeThreadIdRef.current ?? PENDING_THREAD_LOCK_KEY);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      openAbortRef.current?.abort();
      earlierAbortRef.current?.abort();
      searchAbortRef.current?.abort();
      abortAllTurns();
    };
  }, [abortAllTurns]);

  const resetThreadLocalState = useCallback((): void => {
    openSeqRef.current += 1;
    earlierSeqRef.current += 1;
    searchSeqRef.current += 1;
    openAbortRef.current?.abort();
    openAbortRef.current = null;
    earlierAbortRef.current?.abort();
    earlierAbortRef.current = null;
    searchAbortRef.current?.abort();
    searchAbortRef.current = null;
    abortAllTurns();
    setRenameError(null);
    setDeleteThreadError(null);
    setSearchNote(null);
    setActiveCompaction(null);
    setHasMoreMessages(false);
    setNextBeforeCursor(null);
    setLoadingEarlier(false);
    resetStreamUiState();
    clearGitSnapshot();
  }, [abortAllTurns, clearGitSnapshot, resetStreamUiState]);

  const handleOpenThread = useCallback(
    async (threadId: string): Promise<void> => {
      if (activeThreadIdRef.current !== threadId) {
        abortThreadTurn(activeThreadIdRef.current);
      }
      openAbortRef.current?.abort();
      earlierAbortRef.current?.abort();
      const controller = new AbortController();
      openAbortRef.current = controller;
      const seq = ++openSeqRef.current;

      try {
        const prefetched = workspacePrefetch?.consumeThreadDetail(threadId, parseThreadDetail) ?? null;
        const res = prefetched !== null
          ? await prefetched
          : await apiFetch(`/api/threads/${encodeURIComponent(threadId)}`, parseThreadDetail, {
              signal: controller.signal,
            });
        if (!mountedRef.current || controller.signal.aborted || seq !== openSeqRef.current) return;
        if (res.ok && res.envelope?.data) {
          const detail = res.envelope.data;
          activeThreadIdRef.current = threadId;
          setActiveThreadId(threadId);
          setUsingStarterPreview(false);
          setActiveTopicTitle(detail.thread.title);
          setLastRequestId(res.envelope.requestId);
          setExportStatus(null);
          setRenameError(null);
          setDeleteThreadError(null);
          setSearchNote(null);
          clearGitSnapshot();
          setActiveCompaction(detail.compaction ?? null);
          setHasMoreMessages(detail.pagination?.hasMore ?? false);
          setNextBeforeCursor(detail.pagination?.nextBefore ?? null);
          setLoadingEarlier(false);
          resetStreamUiState();
          requestViewReset();
          setMessages(toWorkspaceMessages(detail.messages));
        } else {
          setLastRequestId(res.envelope?.requestId ?? null);
          setExportStatus(res.envelope?.message ?? "Could not open thread.");
          if (res.status === 404) {
            setThreads((prev) => prev.filter((t) => t.id !== threadId));
            if (activeThreadIdRef.current === threadId) {
              activeThreadIdRef.current = null;
              setActiveThreadId(null);
            }
          }
        }
      } catch (err: unknown) {
        if (!mountedRef.current || controller.signal.aborted || seq !== openSeqRef.current || isAbortDomError(err)) {
          return;
        }
        setExportStatus(formatSubmitError(err, "Could not open thread."));
      }
    },
    [
      abortThreadTurn, activeThreadIdRef, clearGitSnapshot, requestViewReset,
      resetStreamUiState, setActiveThreadId, setActiveTopicTitle, setExportStatus,
      setLastRequestId, setMessages, setThreads, setUsingStarterPreview, workspacePrefetch,
    ],
  );

  const handleLoadEarlierMessages = useCallback(async (): Promise<void> => {
    const targetThreadId = activeThreadIdRef.current;
    if (!signedIn || targetThreadId === null || !hasMoreMessages || nextBeforeCursor === null || loadingEarlier) {
      return;
    }
    earlierAbortRef.current?.abort();
    const controller = new AbortController();
    earlierAbortRef.current = controller;
    const seq = ++earlierSeqRef.current;
    const isStale = (): boolean =>
      !mountedRef.current || controller.signal.aborted || seq !== earlierSeqRef.current || activeThreadIdRef.current !== targetThreadId;
    setLoadingEarlier(true);

    try {
      const res = await apiFetch(
        `/api/threads/${encodeURIComponent(targetThreadId)}?before=${encodeURIComponent(nextBeforeCursor)}&limit=50`,
        parseThreadDetail,
        { signal: controller.signal },
      );
      if (isStale()) return;
      if (res.ok && res.envelope?.data) {
        const detail = res.envelope.data;
        const olderMessages = toWorkspaceMessages(detail.messages);
        setMessages((prev) => {
          const seen = new Set(prev.map((m) => m.id));
          return [...olderMessages.filter((m) => !seen.has(m.id)), ...prev];
        });
        setHasMoreMessages(detail.pagination?.hasMore ?? false);
        setNextBeforeCursor(detail.pagination?.nextBefore ?? null);
      } else {
        setWorkspaceError(res.envelope?.message ?? "Could not load earlier messages.");
      }
    } catch (err: unknown) {
      if (isStale()) return;
      setWorkspaceError(formatSubmitError(err, "Network error while loading earlier messages."));
    } finally {
      if (mountedRef.current && seq === earlierSeqRef.current) {
        setLoadingEarlier(false);
      }
    }
  }, [activeThreadIdRef, hasMoreMessages, loadingEarlier, nextBeforeCursor, setMessages, setWorkspaceError, signedIn]);

  const handleSearchTranscript = useCallback(
    async (query: string): Promise<void> => {
      const targetThreadId = activeThreadIdRef.current;
      if (!signedIn || targetThreadId === null || query.trim().length === 0) {
        setSearchNote("Open a saved thread first.");
        return;
      }
      searchAbortRef.current?.abort();
      const controller = new AbortController();
      searchAbortRef.current = controller;
      const seq = ++searchSeqRef.current;
      const isStale = (): boolean =>
        !mountedRef.current || controller.signal.aborted || seq !== searchSeqRef.current || activeThreadIdRef.current !== targetThreadId;

      try {
        const res = await apiFetch(
          `/api/threads/${encodeURIComponent(targetThreadId)}/transcript/search?q=${encodeURIComponent(query.trim())}`,
          parseTranscriptSearchHits,
          { signal: controller.signal },
        );
        if (isStale()) return;
        setSearchNote(res.ok && res.envelope?.data ? `${res.envelope.data.length} match(es)` : "Search unavailable.");
      } catch (err: unknown) {
        if (isStale() || isAbortDomError(err)) return;
        setSearchNote("Search unavailable.");
      }
    },
    [activeThreadIdRef, signedIn],
  );

  const handleRenameThread = useCallback(
    async (rawTitle: string): Promise<boolean> => {
      const targetThreadId = activeThreadIdRef.current;
      if (!signedIn || targetThreadId === null || renaming) return false;
      const trimmed = rawTitle.trim();
      if (trimmed.length === 0) {
        setRenameError("Thread title cannot be empty.");
        return false;
      }
      setRenaming(true);
      setRenameError(null);
      try {
        const res = await apiFetch(
          `/api/threads/${encodeURIComponent(targetThreadId)}`,
          parseThreadUpdatedResult,
          { method: "PATCH", body: JSON.stringify({ title: trimmed }) },
        );
        if (!mountedRef.current) return false;
        const stillSameThread = activeThreadIdRef.current === targetThreadId;
        if (stillSameThread) setLastRequestId(res.envelope?.requestId ?? null);
        if (res.ok && res.envelope?.data?.updated === true) {
          const nextTitle = res.envelope.data.title ?? trimmed;
          setThreads((prev) => prev.map((t) => (t.id === targetThreadId ? { ...t, title: nextTitle } : t)));
          if (stillSameThread) setActiveTopicTitle(nextTitle);
          return true;
        }
        if (res.status === 404) {
          setThreads((prev) => prev.filter((t) => t.id !== targetThreadId));
          if (stillSameThread) {
            activeThreadIdRef.current = null;
            setActiveThreadId(null);
            setRenameError("Thread no longer exists.");
          }
          return false;
        }
        if (stillSameThread) setRenameError(res.envelope?.message ?? "Could not rename thread.");
        return false;
      } catch (err: unknown) {
        if (mountedRef.current && activeThreadIdRef.current === targetThreadId) {
          setRenameError(formatSubmitError(err, "Network error while renaming thread."));
        }
        return false;
      } finally {
        if (mountedRef.current) setRenaming(false);
      }
    },
    [activeThreadIdRef, renaming, setActiveThreadId, setActiveTopicTitle, setLastRequestId, setThreads, signedIn],
  );

  const handleDeleteThread = useCallback(async (): Promise<boolean> => {
    const targetId = activeThreadIdRef.current;
    if (!signedIn || targetId === null || deletingThread) return false;
    abortThreadTurn(targetId);
    setDeletingThread(true);
    setDeleteThreadError(null);
    try {
      const res = await apiFetch(
        `/api/threads/${encodeURIComponent(targetId)}`,
        parseThreadDeletedResult,
        { method: "DELETE" },
      );
      if (!mountedRef.current) return false;
      const stillSameThread = activeThreadIdRef.current === targetId;
      if (stillSameThread) setLastRequestId(res.envelope?.requestId ?? null);
      if ((res.ok && res.envelope?.data?.deleted === true) || res.status === 404) {
        setThreads((prev) => {
          const next = prev.filter((t) => t.id !== targetId);
          onThreadsLoaded?.(next);
          return next;
        });
        if (stillSameThread) {
          activeThreadIdRef.current = null;
          setActiveThreadId(null);
          setUsingStarterPreview(false);
          setActiveTopicTitle("New learning goal");
          setSelectedNodeId("node-start");
          resetThreadLocalState();
          requestViewReset();
          requestComposerText("");
          setMessages([{
            id: `deleted-${Date.now()}`,
            role: "system",
            text: "Thread deleted. Type a new topic below to start another path.",
            createdAtMs: Date.now(),
          }]);
          setExportStatus(res.status === 404 ? "Thread was already removed." : "Thread deleted.");
        }
        return true;
      }
      if (stillSameThread) setDeleteThreadError(res.envelope?.message ?? "Could not delete thread.");
      return false;
    } catch (err: unknown) {
      if (mountedRef.current && activeThreadIdRef.current === targetId) {
        setDeleteThreadError(formatSubmitError(err, "Network error while deleting thread."));
      }
      return false;
    } finally {
      if (mountedRef.current) setDeletingThread(false);
    }
  }, [
    abortThreadTurn, activeThreadIdRef, deletingThread, onThreadsLoaded, requestComposerText,
    requestViewReset, resetThreadLocalState, setActiveThreadId, setActiveTopicTitle,
    setExportStatus, setLastRequestId, setMessages, setSelectedNodeId, setThreads,
    setUsingStarterPreview, signedIn,
  ]);

  const handleImportJsonFile = useCallback(
    async (file: File): Promise<void> => {
      if (!signedIn || importing) return;
      if (file.size > 512_000) {
        setWorkspaceError("Import JSON file must be 512 KB or smaller.");
        return;
      }
      setImporting(true);
      setWorkspaceError(null);
      setExportStatus(null);
      try {
        const rawText = await file.text();
        if (!mountedRef.current) return;
        const normalized = normalizeThreadImportPayload(rawText);
        if (!normalized.ok) {
          setWorkspaceError(normalized.message);
          return;
        }
        const res = await apiFetch("/api/threads/import-json", parseThreadImportResult, {
          method: "POST",
          body: normalized.payloadJson,
        });
        if (!mountedRef.current) return;
        setLastRequestId(res.envelope?.requestId ?? null);
        if (!res.ok || !res.envelope?.data) {
          setWorkspaceError(res.envelope?.message ?? "Could not import thread JSON.");
          return;
        }
        const imported = res.envelope.data;
        const listRes = await apiFetch("/api/threads", parseThreadSummaries);
        if (!mountedRef.current) return;
        if (listRes.ok && listRes.envelope?.data) {
          setThreads(listRes.envelope.data);
          onThreadsLoaded?.(listRes.envelope.data);
        }
        await handleOpenThread(imported.id);
        if (!mountedRef.current) return;
        setExportStatus(
          imported.deduplicated
            ? "Thread already imported; opened existing copy."
            : "Imported thread JSON.",
        );
      } catch (err: unknown) {
        if (mountedRef.current) {
          setWorkspaceError(formatSubmitError(err, "Failed to import thread JSON."));
        }
      } finally {
        if (mountedRef.current) setImporting(false);
      }
    },
    [handleOpenThread, importing, onThreadsLoaded, setExportStatus, setLastRequestId, setThreads, setWorkspaceError, signedIn],
  );

  return {
    sending,
    sendingThreadIds: turn.sendingThreadIds,
    streamingReply: turn.streamingReply,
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
