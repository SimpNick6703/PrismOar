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
  rollbackFailedMessage,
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
  parseThreadSummary,
  parseThreadUpdatedResult,
  parseTranscriptSearchHits,
  type CreditsSummary,
  type ThreadCompactionSummary,
  type ThreadSummary,
} from "./parsers.js";
import { streamWorkspaceTurn } from "./turn-stream.js";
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
      if (!deps.isMounted() || token !== seq) {
        return;
      }
      if (credRes.ok && credRes.envelope?.data) {
        deps.onCredits(credRes.envelope.data);
      }
    } catch {
      // Non-blocking background refresh: retain prior credits pill on transient errors.
    }
  };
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
 * Orchestrates workspace thread CRUD, cursor pagination, turn submission,
 * transcript search, JSON import, and non-blocking credits refresh with
 * AbortController, monotonic sequence tokens, and active-thread race guards.
 */
export function useThreadActions({
  signedIn,
  activeBundle,
  activeThreadIdRef,
  activeTopicTitle,
  learningMap,
  models,
  selectedModel,
  selectedNodeId,
  workspacePrefetch,
  onThreadsLoaded,
  setThreads,
  setActiveThreadId,
  setUsingStarterPreview,
  setActiveTopicTitle,
  setSelectedNodeId,
  setMessages,
  setLastRequestId,
  setExportStatus,
  setWorkspaceError,
  setCredits,
  requestViewReset,
  requestComposerText,
  clearGitSnapshot,
}: UseThreadActionsParams): UseThreadActionsResult {
  const [sending, setSending] = useState(false);
  const [streamingMessageId, setStreamingMessageId] = useState<string | null>(null);
  const [streamStatusMessage, setStreamStatusMessage] = useState<string | null>(null);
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

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      openAbortRef.current?.abort();
      earlierAbortRef.current?.abort();
      searchAbortRef.current?.abort();
    };
  }, []);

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
    setRenameError(null);
    setDeleteThreadError(null);
    setSearchNote(null);
    setActiveCompaction(null);
    setHasMoreMessages(false);
    setNextBeforeCursor(null);
    setLoadingEarlier(false);
    setStreamingMessageId(null);
    setStreamStatusMessage(null);
    clearGitSnapshot();
  }, [clearGitSnapshot]);

  const handleOpenThread = useCallback(
    async (threadId: string): Promise<void> => {
      openAbortRef.current?.abort();
      earlierAbortRef.current?.abort();
      const controller = new AbortController();
      openAbortRef.current = controller;
      const seq = ++openSeqRef.current;

      try {
        const prefetchedPromise =
          workspacePrefetch?.consumeThreadDetail(threadId, parseThreadDetail) ?? null;
        const res =
          prefetchedPromise !== null
            ? await prefetchedPromise
            : await apiFetch(`/api/threads/${encodeURIComponent(threadId)}`, parseThreadDetail, {
                signal: controller.signal,
              });
        if (!mountedRef.current || controller.signal.aborted || seq !== openSeqRef.current) {
          return;
        }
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
          setStreamingMessageId(null);
          setStreamStatusMessage(null);
          requestViewReset();
          setMessages(
            detail.messages.map((m) => ({
              id: m.id,
              role: m.role === "user" ? "user" : m.role === "assistant" ? "assistant" : "system",
              text: m.contentText,
              createdAtMs: m.createdAt,
            })),
          );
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
        if (
          !mountedRef.current ||
          controller.signal.aborted ||
          seq !== openSeqRef.current ||
          (err instanceof DOMException && err.name === "AbortError")
        ) {
          return;
        }
        setExportStatus(formatSubmitError(err, "Could not open thread."));
      }
    },
    [
      activeThreadIdRef,
      clearGitSnapshot,
      requestViewReset,
      setActiveThreadId,
      setActiveTopicTitle,
      setExportStatus,
      setLastRequestId,
      setMessages,
      setThreads,
      setUsingStarterPreview,
      workspacePrefetch,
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
    setLoadingEarlier(true);

    try {
      const res = await apiFetch(
        `/api/threads/${encodeURIComponent(targetThreadId)}?before=${encodeURIComponent(nextBeforeCursor)}&limit=50`,
        parseThreadDetail,
        { signal: controller.signal },
      );
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        seq !== earlierSeqRef.current ||
        activeThreadIdRef.current !== targetThreadId
      ) {
        return;
      }
      if (res.ok && res.envelope?.data) {
        const detail = res.envelope.data;
        const olderMessages: WorkspaceMessage[] = detail.messages.map((m) => ({
          id: m.id,
          role: m.role === "user" ? "user" : m.role === "assistant" ? "assistant" : "system",
          text: m.contentText,
          createdAtMs: m.createdAt,
        }));
        setMessages((prev) => {
          const seen = new Set(prev.map((m) => m.id));
          const uniqueOlder = olderMessages.filter((m) => !seen.has(m.id));
          return [...uniqueOlder, ...prev];
        });
        setHasMoreMessages(detail.pagination?.hasMore ?? false);
        setNextBeforeCursor(detail.pagination?.nextBefore ?? null);
      } else {
        setWorkspaceError(res.envelope?.message ?? "Could not load earlier messages.");
      }
    } catch (err: unknown) {
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        seq !== earlierSeqRef.current ||
        activeThreadIdRef.current !== targetThreadId
      ) {
        return;
      }
      setWorkspaceError(formatSubmitError(err, "Network error while loading earlier messages."));
    } finally {
      if (mountedRef.current && seq === earlierSeqRef.current) {
        setLoadingEarlier(false);
      }
    }
  }, [
    activeThreadIdRef,
    hasMoreMessages,
    loadingEarlier,
    nextBeforeCursor,
    setMessages,
    setWorkspaceError,
    signedIn,
  ]);

  const handleSubmitMessage = useCallback(
    async (trimmed: string): Promise<boolean> => {
      if (trimmed.length === 0 || sending) {
        return false;
      }
      const now = Date.now();
      if (!signedIn) {
        setMessages((prev) => [
          ...prev,
          { id: `u-${now}`, role: "user", text: trimmed, createdAtMs: now },
          {
            id: `s-${now + 1}`,
            role: "system",
            text: "Recorded locally. Sign in for live AI replies and automatic checkpoints.",
            createdAtMs: now + 1,
          },
        ]);
        return true;
      }

      setExportStatus(null);
      setSending(true);
      setWorkspaceError(null);
      let optimisticId: string | null = null;
      let liveAssistantId: string | null = null;
      let targetThreadId = activeThreadIdRef.current;

      try {
        if (targetThreadId === null) {
          const created = await apiFetch("/api/threads", parseThreadSummary, {
            method: "POST",
            body: JSON.stringify({
              mode: activeBundle?.mode ?? "guided_chat",
              starterId: activeBundle?.id ?? null,
            }),
          });
          if (!created.ok || !created.envelope?.data) {
            if (mountedRef.current && activeThreadIdRef.current === null) {
              setWorkspaceError(created.envelope?.message ?? "Could not create thread.");
            }
            return false;
          }
          const createdThread = created.envelope.data;
          setThreads((prev) => [createdThread, ...prev]);
          if (activeThreadIdRef.current !== null) {
            return false;
          }
          targetThreadId = createdThread.id;
          activeThreadIdRef.current = targetThreadId;
          setActiveThreadId(targetThreadId);
          setActiveTopicTitle(trimmed.slice(0, 48));
        }

        const boundThreadId = targetThreadId;
        optimisticId = `u-${now}`;
        const currentOptimisticId = optimisticId;
        setMessages((prev) => [
          ...prev,
          { id: currentOptimisticId, role: "user", text: trimmed, createdAtMs: now },
        ]);
        const chosenMeta = models.find((m) => m.id === selectedModel);
        const activeNode = learningMap.nodes.find((n) => n.id === selectedNodeId);
        let assistantMsgId = `a-stream-${now}`;
        let insertedAssistantBubble = false;

        const streamResult = await streamWorkspaceTurn(
          boundThreadId,
          {
            message: trimmed,
            model: selectedModel,
            contextLength: chosenMeta?.contextLength ?? 128000,
            activeNodeContext: `${activeNode?.kind ?? "start"}: ${activeNode?.label ?? activeTopicTitle}`,
          },
          {
            onStart: (start) => {
              if (!mountedRef.current || activeThreadIdRef.current !== boundThreadId) {
                return;
              }
              setLastRequestId(start.requestId);
              assistantMsgId = start.assistantMessageId;
              liveAssistantId = assistantMsgId;
              insertedAssistantBubble = true;
              setStreamingMessageId(assistantMsgId);
              setStreamStatusMessage("Assistant is responding");
              setMessages((prev) => [
                ...prev,
                {
                  id: assistantMsgId,
                  role: "assistant",
                  text: "",
                  createdAtMs: Date.now(),
                },
              ]);
            },
            onDelta: (deltaText) => {
              if (!mountedRef.current || activeThreadIdRef.current !== boundThreadId) {
                return;
              }
              if (!insertedAssistantBubble) {
                insertedAssistantBubble = true;
                liveAssistantId = assistantMsgId;
                setStreamingMessageId(assistantMsgId);
                setStreamStatusMessage("Assistant is responding");
                setMessages((prev) => [
                  ...prev,
                  {
                    id: assistantMsgId,
                    role: "assistant",
                    text: deltaText,
                    createdAtMs: Date.now(),
                  },
                ]);
                return;
              }
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantMsgId ? { ...m, text: `${m.text}${deltaText}` } : m,
                ),
              );
            },
          },
        );

        const stillSameThread = mountedRef.current && activeThreadIdRef.current === boundThreadId;
        if (stillSameThread) {
          setLastRequestId(streamResult.requestId);
        }

        let succeeded = false;
        if (streamResult.kind === "completed") {
          // Clear optimisticId immediately once the turn commits so background steps never roll it back.
          optimisticId = null;
          liveAssistantId = null;
          const nextTitle = streamResult.data.title;
          setThreads((prev) =>
            prev.map((t) => (t.id === boundThreadId ? { ...t, title: nextTitle } : t)),
          );
          if (stillSameThread) {
            const assistant = streamResult.data.assistantMessage;
            const decision = streamResult.data.decision ?? null;
            const classifiedOffTopic =
              decision !== null
                ? decision.route === "detour" || decision.offTopicProb >= 0.65
                : undefined;
            const finalizedAssistant: WorkspaceMessage = {
              id: assistant.id,
              role: "assistant",
              text: assistant.contentText,
              createdAtMs: assistant.createdAt,
              ...(decision !== null ? { prismDecision: decision } : {}),
            };
            setMessages((prev) => {
              const updatedUser = prev.map((m) =>
                m.id === currentOptimisticId && classifiedOffTopic !== undefined
                  ? { ...m, offTopic: classifiedOffTopic }
                  : m,
              );
              const hasLive = updatedUser.some((m) => m.id === assistantMsgId);
              if (hasLive) {
                return updatedUser.map((m) =>
                  m.id === assistantMsgId ? finalizedAssistant : m,
                );
              }
              return [...updatedUser, finalizedAssistant];
            });
            setActiveTopicTitle(nextTitle);
            setStreamingMessageId(null);
            setStreamStatusMessage("Assistant response complete");
          }
          succeeded = true;
        } else if (stillSameThread) {
          setMessages((prev) => {
            const withoutUser = rollbackFailedMessage(prev, currentOptimisticId);
            return insertedAssistantBubble
              ? rollbackFailedMessage(withoutUser, assistantMsgId)
              : withoutUser;
          });
          setWorkspaceError(streamResult.message);
          setStreamingMessageId(null);
          setStreamStatusMessage("Assistant response failed");
        }

        void refreshCreditsRef.current?.();
        return succeeded;
      } catch (err: unknown) {
        if (
          mountedRef.current &&
          optimisticId !== null &&
          activeThreadIdRef.current === targetThreadId
        ) {
          const failedUserId = optimisticId;
          const failedAssistantId = liveAssistantId;
          setMessages((prev) => {
            const withoutUser = rollbackFailedMessage(prev, failedUserId);
            return failedAssistantId !== null
              ? rollbackFailedMessage(withoutUser, failedAssistantId)
              : withoutUser;
          });
        }
        if (mountedRef.current && activeThreadIdRef.current === targetThreadId) {
          setWorkspaceError(formatSubmitError(err, "Network error while sending message."));
          setStreamingMessageId(null);
          setStreamStatusMessage("Assistant response failed");
        }
        return false;
      } finally {
        if (mountedRef.current) {
          setSending(false);
          setStreamingMessageId(null);
        }
      }
    },
    [
      activeBundle?.id,
      activeBundle?.mode,
      activeThreadIdRef,
      activeTopicTitle,
      learningMap.nodes,
      models,
      selectedModel,
      selectedNodeId,
      sending,
      setActiveThreadId,
      setActiveTopicTitle,
      setExportStatus,
      setLastRequestId,
      setMessages,
      setThreads,
      setWorkspaceError,
      signedIn,
    ],
  );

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

      try {
        const res = await apiFetch(
          `/api/threads/${encodeURIComponent(targetThreadId)}/transcript/search?q=${encodeURIComponent(query.trim())}`,
          parseTranscriptSearchHits,
          { signal: controller.signal },
        );
        if (
          !mountedRef.current ||
          controller.signal.aborted ||
          seq !== searchSeqRef.current ||
          activeThreadIdRef.current !== targetThreadId
        ) {
          return;
        }
        if (res.ok && res.envelope?.data) {
          setSearchNote(`${res.envelope.data.length} match(es)`);
        } else {
          setSearchNote("Search unavailable.");
        }
      } catch (err: unknown) {
        if (
          !mountedRef.current ||
          controller.signal.aborted ||
          seq !== searchSeqRef.current ||
          activeThreadIdRef.current !== targetThreadId ||
          (err instanceof DOMException && err.name === "AbortError")
        ) {
          return;
        }
        setSearchNote("Search unavailable.");
      }
    },
    [activeThreadIdRef, signedIn],
  );

  const handleRenameThread = useCallback(
    async (rawTitle: string): Promise<boolean> => {
      const targetThreadId = activeThreadIdRef.current;
      if (!signedIn || targetThreadId === null || renaming) {
        return false;
      }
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
          {
            method: "PATCH",
            body: JSON.stringify({ title: trimmed }),
          },
        );
        const stillSameThread = mountedRef.current && activeThreadIdRef.current === targetThreadId;
        if (stillSameThread) {
          setLastRequestId(res.envelope?.requestId ?? null);
        }
        if (res.ok && res.envelope?.data?.updated === true) {
          const nextTitle = res.envelope.data.title ?? trimmed;
          setThreads((prev) =>
            prev.map((t) => (t.id === targetThreadId ? { ...t, title: nextTitle } : t)),
          );
          if (stillSameThread) {
            setActiveTopicTitle(nextTitle);
          }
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
        if (stillSameThread) {
          setRenameError(res.envelope?.message ?? "Could not rename thread.");
        }
        return false;
      } catch (err: unknown) {
        if (mountedRef.current && activeThreadIdRef.current === targetThreadId) {
          setRenameError(formatSubmitError(err, "Network error while renaming thread."));
        }
        return false;
      } finally {
        if (mountedRef.current) {
          setRenaming(false);
        }
      }
    },
    [
      activeThreadIdRef,
      renaming,
      setActiveThreadId,
      setActiveTopicTitle,
      setLastRequestId,
      setThreads,
      signedIn,
    ],
  );

  const handleDeleteThread = useCallback(async (): Promise<boolean> => {
    const targetId = activeThreadIdRef.current;
    if (!signedIn || targetId === null || deletingThread) {
      return false;
    }
    setDeletingThread(true);
    setDeleteThreadError(null);
    try {
      const res = await apiFetch(
        `/api/threads/${encodeURIComponent(targetId)}`,
        parseThreadDeletedResult,
        { method: "DELETE" },
      );
      const stillSameThread = mountedRef.current && activeThreadIdRef.current === targetId;
      if (stillSameThread) {
        setLastRequestId(res.envelope?.requestId ?? null);
      }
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
          setMessages([
            {
              id: `deleted-${Date.now()}`,
              role: "system",
              text: "Thread deleted. Type a new topic below to start another path.",
              createdAtMs: Date.now(),
            },
          ]);
          setExportStatus(res.status === 404 ? "Thread was already removed." : "Thread deleted.");
        }
        return true;
      }
      if (stillSameThread) {
        setDeleteThreadError(res.envelope?.message ?? "Could not delete thread.");
      }
      return false;
    } catch (err: unknown) {
      if (mountedRef.current && activeThreadIdRef.current === targetId) {
        setDeleteThreadError(formatSubmitError(err, "Network error while deleting thread."));
      }
      return false;
    } finally {
      if (mountedRef.current) {
        setDeletingThread(false);
      }
    }
  }, [
    activeThreadIdRef,
    deletingThread,
    onThreadsLoaded,
    requestComposerText,
    requestViewReset,
    resetThreadLocalState,
    setActiveThreadId,
    setActiveTopicTitle,
    setExportStatus,
    setLastRequestId,
    setMessages,
    setSelectedNodeId,
    setThreads,
    setUsingStarterPreview,
    signedIn,
  ]);

  const handleImportJsonFile = useCallback(
    async (file: File): Promise<void> => {
      if (!signedIn || importing) {
        return;
      }
      if (file.size > 512_000) {
        setWorkspaceError("Import JSON file must be 512 KB or smaller.");
        return;
      }
      setImporting(true);
      setWorkspaceError(null);
      setExportStatus(null);
      try {
        const rawText = await file.text();
        const normalized = normalizeThreadImportPayload(rawText);
        if (!normalized.ok) {
          setWorkspaceError(normalized.message);
          return;
        }
        const res = await apiFetch("/api/threads/import-json", parseThreadImportResult, {
          method: "POST",
          body: normalized.payloadJson,
        });
        setLastRequestId(res.envelope?.requestId ?? null);
        if (!res.ok || !res.envelope?.data) {
          setWorkspaceError(res.envelope?.message ?? "Could not import thread JSON.");
          return;
        }
        const imported = res.envelope.data;
        const listRes = await apiFetch("/api/threads", parseThreadSummaries);
        if (listRes.ok && listRes.envelope?.data) {
          setThreads(listRes.envelope.data);
          onThreadsLoaded?.(listRes.envelope.data);
        }
        await handleOpenThread(imported.id);
        setExportStatus(
          imported.deduplicated
            ? "Thread already imported; opened existing copy."
            : "Imported thread JSON.",
        );
      } catch (err: unknown) {
        setWorkspaceError(formatSubmitError(err, "Failed to import thread JSON."));
      } finally {
        if (mountedRef.current) {
          setImporting(false);
        }
      }
    },
    [
      handleOpenThread,
      importing,
      onThreadsLoaded,
      setExportStatus,
      setLastRequestId,
      setThreads,
      setWorkspaceError,
      signedIn,
    ],
  );

  return {
    sending,
    streamingMessageId,
    streamStatusMessage,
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
    handleSubmitMessage,
    handleSearchTranscript,
    handleRenameThread,
    handleDeleteThread,
    handleImportJsonFile,
  };
}
