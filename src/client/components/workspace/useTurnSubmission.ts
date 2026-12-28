import {
  useCallback,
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
import { parseThreadSummary, type ThreadSummary } from "./parsers.js";
import { streamWorkspaceTurn } from "./turn-stream.js";

/**
 * Sentinel lock key used while a brand-new thread is being created via
 * `POST /api/threads` before a server thread ID exists.
 */
export const PENDING_THREAD_LOCK_KEY = "__pending_thread__";

/**
 * Isolated in-flight assistant reply rendered outside the committed `messages`
 * array so per-token SSE deltas do not invalidate learning-map or list memos.
 */
export interface StreamingReply {
  readonly id: string;
  readonly text: string;
  readonly createdAtMs: number;
}

export interface TurnSubmissionControllerDeps {
  readonly isMounted: () => boolean;
  readonly getSignedIn: () => boolean;
  readonly getActiveBundle: () => CartridgeBundle | null;
  readonly activeThreadIdRef: MutableRefObject<string | null>;
  readonly getActiveTopicTitle: () => string;
  readonly getLearningMap: () => LearningMapModel;
  readonly getModels: () => readonly WorkspaceModelItem[];
  readonly getSelectedModel: () => string;
  readonly getSelectedNodeId: () => string;
  readonly setThreads: Dispatch<SetStateAction<readonly ThreadSummary[]>>;
  readonly setActiveThreadId: (next: string | null) => void;
  readonly setActiveTopicTitle: (next: string) => void;
  readonly setMessages: Dispatch<SetStateAction<readonly WorkspaceMessage[]>>;
  readonly setLastRequestId: (next: string | null) => void;
  readonly setExportStatus: (next: string | null) => void;
  readonly setWorkspaceError: (next: string | null) => void;
  readonly setStreamingReply: (next: StreamingReply | null) => void;
  readonly setStreamingMessageId: (next: string | null) => void;
  readonly setStreamStatusMessage: (next: string | null) => void;
  readonly onSendingThreadIdsChange: (next: ReadonlySet<string>) => void;
  readonly onRefreshCredits: () => void;
  readonly now?: () => number;
  readonly requestFrame?: (cb: () => void) => number;
  readonly cancelFrame?: (id: number) => void;
  readonly apiFetchImpl?: typeof apiFetch;
  readonly streamTurnImpl?: typeof streamWorkspaceTurn;
}

export interface TurnSubmissionController {
  readonly submitMessage: (trimmed: string) => Promise<boolean>;
  readonly abortThreadTurn: (threadId: string | null) => void;
  readonly abortAllTurns: () => void;
  readonly cancelPendingStreamFlush: () => void;
  readonly getSendingThreadIds: () => ReadonlySet<string>;
}

interface PendingStreamFlush {
  readonly threadId: string;
  readonly signal: AbortSignal;
  readonly id: string;
  readonly createdAtMs: number;
  readonly getText: () => string;
}

function isAbortLikeError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) {
    return true;
  }
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

/**
 * Creates a pure, framework-agnostic turn submission controller with:
 * - Per-thread `Map<string, AbortController>` cancellation
 * - Synchronous `Set<string>` ref lock (including `PENDING_THREAD_LOCK_KEY`)
 * - Per-thread `sendingThreadIds` snapshots
 * - Optimistic user message ID reconciliation with `start.userMessageId`
 * - Animation-frame-batched `streamingReply` updates outside `messages`
 * - Strict `isMounted()` guards around all async state updates
 */
export function createTurnSubmissionController(
  deps: TurnSubmissionControllerDeps,
): TurnSubmissionController {
  const fetchApi = deps.apiFetchImpl ?? apiFetch;
  const runStreamTurn = deps.streamTurnImpl ?? streamWorkspaceTurn;
  const nowFn = deps.now ?? Date.now;

  const activeControllers = new Map<string, AbortController>();
  const inFlightLocks = new Set<string>();
  const submissionTokens = new Map<string, number>();
  let nextSubmissionToken = 0;
  let pendingFrameId: number | null = null;
  let pendingFlush: PendingStreamFlush | null = null;

  const resolveRequestFrame = (): ((cb: () => void) => number) | null => {
    if (deps.requestFrame !== undefined) {
      return deps.requestFrame;
    }
    if (typeof globalThis.requestAnimationFrame === "function") {
      return (cb) => globalThis.requestAnimationFrame(cb);
    }
    return null;
  };

  const resolveCancelFrame = (): ((id: number) => void) | null => {
    if (deps.cancelFrame !== undefined) {
      return deps.cancelFrame;
    }
    if (typeof globalThis.cancelAnimationFrame === "function") {
      return (id) => globalThis.cancelAnimationFrame(id);
    }
    return null;
  };

  const cancelPendingStreamFlush = (): void => {
    if (pendingFrameId !== null) {
      const idToCancel = pendingFrameId;
      pendingFrameId = null;
      resolveCancelFrame()?.(idToCancel);
    }
    pendingFlush = null;
  };

  const publishSending = (): void => {
    if (deps.isMounted()) {
      deps.onSendingThreadIdsChange(new Set(inFlightLocks));
    }
  };

  const abortThreadTurn = (threadId: string | null): void => {
    const key = threadId ?? PENDING_THREAD_LOCK_KEY;
    if (pendingFlush !== null && pendingFlush.threadId === key) {
      cancelPendingStreamFlush();
    }
    const controller = activeControllers.get(key);
    const hadLock = inFlightLocks.has(key);
    activeControllers.delete(key);
    submissionTokens.delete(key);
    inFlightLocks.delete(key);
    controller?.abort();
    if (deps.isMounted() && (deps.activeThreadIdRef.current ?? PENDING_THREAD_LOCK_KEY) === key) {
      deps.setStreamingReply(null);
      deps.setStreamingMessageId(null);
    }
    if (hadLock || controller !== undefined) {
      publishSending();
    }
  };

  const abortAllTurns = (): void => {
    cancelPendingStreamFlush();
    const controllers = Array.from(activeControllers.values());
    const hadAny = inFlightLocks.size > 0 || controllers.length > 0;
    activeControllers.clear();
    submissionTokens.clear();
    inFlightLocks.clear();
    for (const controller of controllers) {
      controller.abort();
    }
    if (deps.isMounted()) {
      deps.setStreamingReply(null);
      deps.setStreamingMessageId(null);
    }
    if (hadAny) {
      publishSending();
    }
  };

  const submitMessage = async (trimmed: string): Promise<boolean> => {
    if (trimmed.length === 0) {
      return false;
    }
    const now = nowFn();
    if (!deps.getSignedIn()) {
      if (deps.isMounted()) {
        deps.setMessages((prev) => [
          ...prev,
          { id: `u-${now}`, role: "user", text: trimmed, createdAtMs: now },
          {
            id: `s-${now + 1}`,
            role: "system",
            text: "Recorded locally. Sign in for live AI replies and automatic checkpoints.",
            createdAtMs: now + 1,
          },
        ]);
      }
      return true;
    }

    let targetThreadId = deps.activeThreadIdRef.current;
    let lockKey = targetThreadId ?? PENDING_THREAD_LOCK_KEY;
    if (inFlightLocks.has(lockKey)) {
      return false;
    }

    const token = ++nextSubmissionToken;
    let currentController = new AbortController();
    inFlightLocks.add(lockKey);
    submissionTokens.set(lockKey, token);
    activeControllers.set(lockKey, currentController);
    publishSending();

    if (deps.isMounted()) {
      deps.setExportStatus(null);
      deps.setWorkspaceError(null);
    }

    let boundThreadId: string | null = targetThreadId;
    let currentUserMsgId: string | null = null;

    try {
      if (targetThreadId === null) {
        const activeBundle = deps.getActiveBundle();
        const created = await fetchApi("/api/threads", parseThreadSummary, {
          method: "POST",
          body: JSON.stringify({
            mode: activeBundle?.mode ?? "guided_chat",
            starterId: activeBundle?.id ?? null,
          }),
          signal: currentController.signal,
        });
        if (!deps.isMounted() || currentController.signal.aborted) {
          return false;
        }
        if (!created.ok || !created.envelope?.data) {
          if (deps.activeThreadIdRef.current === null) {
            deps.setWorkspaceError(created.envelope?.message ?? "Could not create thread.");
          }
          return false;
        }
        const createdThread = created.envelope.data;
        deps.setThreads((prev) => [createdThread, ...prev]);
        if (deps.activeThreadIdRef.current !== null) {
          return false;
        }

        // Transfer synchronous lock and AbortController from sentinel key to new thread ID.
        if (submissionTokens.get(PENDING_THREAD_LOCK_KEY) === token) {
          inFlightLocks.delete(PENDING_THREAD_LOCK_KEY);
          submissionTokens.delete(PENDING_THREAD_LOCK_KEY);
          activeControllers.delete(PENDING_THREAD_LOCK_KEY);
        }
        targetThreadId = createdThread.id;
        boundThreadId = targetThreadId;
        lockKey = targetThreadId;
        currentController = new AbortController();
        inFlightLocks.add(lockKey);
        submissionTokens.set(lockKey, token);
        activeControllers.set(lockKey, currentController);

        deps.activeThreadIdRef.current = targetThreadId;
        deps.setActiveThreadId(targetThreadId);
        deps.setActiveTopicTitle(trimmed.slice(0, 48));
        publishSending();
      }

      const activeThreadId = targetThreadId;
      boundThreadId = activeThreadId;
      const streamController = currentController;
      const optimisticUserId = `u-${now}`;
      currentUserMsgId = optimisticUserId;

      if (deps.isMounted() && deps.activeThreadIdRef.current === activeThreadId) {
        deps.setMessages((prev) => [
          ...prev,
          { id: optimisticUserId, role: "user", text: trimmed, createdAtMs: now },
        ]);
      }

      const selectedModel = deps.getSelectedModel();
      const chosenMeta = deps.getModels().find((m) => m.id === selectedModel);
      const selectedNodeId = deps.getSelectedNodeId();
      const activeNode = deps.getLearningMap().nodes.find((n) => n.id === selectedNodeId);
      const activeTopicTitle = deps.getActiveTopicTitle();
      let assistantMsgId = `a-stream-${now}`;
      let assistantCreatedAtMs = now;
      let bufferedAssistantText = "";

      const flushStreamingReply = (): void => {
        if (
          !deps.isMounted() ||
          streamController.signal.aborted ||
          deps.activeThreadIdRef.current !== activeThreadId
        ) {
          return;
        }
        deps.setStreamingMessageId(assistantMsgId);
        deps.setStreamStatusMessage("Assistant is responding");
        deps.setStreamingReply({
          id: assistantMsgId,
          text: bufferedAssistantText,
          createdAtMs: assistantCreatedAtMs,
        });
      };

      const streamResult = await runStreamTurn(
        activeThreadId,
        {
          message: trimmed,
          model: selectedModel,
          contextLength: chosenMeta?.contextLength ?? 128000,
          activeNodeContext: `${activeNode?.kind ?? "start"}: ${activeNode?.label ?? activeTopicTitle}`,
        },
        {
          onStart: (start) => {
            if (!deps.isMounted() || streamController.signal.aborted) {
              return;
            }
            const previousUserId = currentUserMsgId;
            currentUserMsgId = start.userMessageId;
            assistantMsgId = start.assistantMessageId;
            assistantCreatedAtMs = nowFn();
            bufferedAssistantText = "";
            if (deps.activeThreadIdRef.current !== activeThreadId) {
              return;
            }
            cancelPendingStreamFlush();
            deps.setLastRequestId(start.requestId);
            if (previousUserId !== null) {
              deps.setMessages((prev) =>
                prev.map((m) =>
                  m.id === previousUserId ? { ...m, id: start.userMessageId } : m,
                ),
              );
            }
            deps.setStreamingMessageId(assistantMsgId);
            deps.setStreamStatusMessage("Assistant is responding");
            deps.setStreamingReply({
              id: assistantMsgId,
              text: "",
              createdAtMs: assistantCreatedAtMs,
            });
          },
          onDelta: (deltaText) => {
            if (
              !deps.isMounted() ||
              streamController.signal.aborted ||
              deps.activeThreadIdRef.current !== activeThreadId
            ) {
              return;
            }
            bufferedAssistantText += deltaText;
            const scheduleFrame = resolveRequestFrame();
            if (scheduleFrame === null) {
              flushStreamingReply();
              return;
            }
            if (pendingFlush !== null && pendingFlush.threadId !== activeThreadId) {
              cancelPendingStreamFlush();
            }
            pendingFlush = {
              threadId: activeThreadId,
              signal: streamController.signal,
              id: assistantMsgId,
              createdAtMs: assistantCreatedAtMs,
              getText: () => bufferedAssistantText,
            };
            if (pendingFrameId === null) {
              pendingFrameId = scheduleFrame(() => {
                pendingFrameId = null;
                const next = pendingFlush;
                pendingFlush = null;
                if (
                  next === null ||
                  !deps.isMounted() ||
                  next.signal.aborted ||
                  deps.activeThreadIdRef.current !== next.threadId
                ) {
                  return;
                }
                deps.setStreamingMessageId(next.id);
                deps.setStreamStatusMessage("Assistant is responding");
                deps.setStreamingReply({
                  id: next.id,
                  text: next.getText(),
                  createdAtMs: next.createdAtMs,
                });
              });
            }
          },
        },
        fetch,
        streamController.signal,
      );

      if (pendingFlush?.threadId === activeThreadId) {
        cancelPendingStreamFlush();
      }
      if (!deps.isMounted()) {
        return false;
      }
      const stillSameThread = deps.activeThreadIdRef.current === activeThreadId;

      if (streamResult.kind === "aborted") {
        if (stillSameThread) {
          deps.setStreamingReply(null);
          deps.setStreamingMessageId(null);
          deps.setStreamStatusMessage(null);
        }
        return false;
      }

      if (stillSameThread) {
        deps.setLastRequestId(streamResult.requestId);
      }

      let succeeded = false;
      if (streamResult.kind === "completed") {
        const reconciledUserId = currentUserMsgId;
        // Clear rollback ID once committed so subsequent steps never roll back committed turns.
        currentUserMsgId = null;
        const nextTitle = streamResult.data.title;
        deps.setThreads((prev) =>
          prev.map((t) => (t.id === activeThreadId ? { ...t, title: nextTitle } : t)),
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
          deps.setStreamingReply(null);
          deps.setStreamingMessageId(null);
          deps.setMessages((prev) => {
            const updatedUser =
              reconciledUserId !== null && classifiedOffTopic !== undefined
                ? prev.map((m) =>
                    m.id === reconciledUserId ? { ...m, offTopic: classifiedOffTopic } : m,
                  )
                : prev;
            const hasExisting = updatedUser.some((m) => m.id === finalizedAssistant.id);
            if (hasExisting) {
              return updatedUser.map((m) =>
                m.id === finalizedAssistant.id ? finalizedAssistant : m,
              );
            }
            return [...updatedUser, finalizedAssistant];
          });
          deps.setActiveTopicTitle(nextTitle);
          deps.setStreamStatusMessage("Assistant response complete");
        }
        succeeded = true;
      } else if (stillSameThread) {
        const failedUserId = currentUserMsgId;
        deps.setStreamingReply(null);
        deps.setStreamingMessageId(null);
        if (failedUserId !== null) {
          deps.setMessages((prev) => rollbackFailedMessage(prev, failedUserId));
        }
        deps.setWorkspaceError(streamResult.message);
        deps.setStreamStatusMessage("Assistant response failed");
      }

      deps.onRefreshCredits();
      return succeeded;
    } catch (err: unknown) {
      if (boundThreadId !== null && pendingFlush?.threadId === boundThreadId) {
        cancelPendingStreamFlush();
      }
      if (!deps.isMounted() || isAbortLikeError(err, currentController.signal)) {
        if (deps.isMounted() && boundThreadId !== null && deps.activeThreadIdRef.current === boundThreadId) {
          deps.setStreamingReply(null);
          deps.setStreamingMessageId(null);
          deps.setStreamStatusMessage(null);
        }
        return false;
      }
      if (boundThreadId !== null && deps.activeThreadIdRef.current === boundThreadId) {
        const failedUserId = currentUserMsgId;
        deps.setStreamingReply(null);
        deps.setStreamingMessageId(null);
        if (failedUserId !== null) {
          deps.setMessages((prev) => rollbackFailedMessage(prev, failedUserId));
        }
        deps.setWorkspaceError(formatSubmitError(err, "Network error while sending message."));
        deps.setStreamStatusMessage("Assistant response failed");
      }
      return false;
    } finally {
      if (boundThreadId !== null && pendingFlush?.threadId === boundThreadId) {
        cancelPendingStreamFlush();
      }
      if (submissionTokens.get(lockKey) === token) {
        submissionTokens.delete(lockKey);
        activeControllers.delete(lockKey);
        inFlightLocks.delete(lockKey);
        publishSending();
      }
      if (
        deps.isMounted() &&
        boundThreadId !== null &&
        deps.activeThreadIdRef.current === boundThreadId
      ) {
        deps.setStreamingReply(null);
        deps.setStreamingMessageId(null);
      }
    }
  };

  return {
    submitMessage,
    abortThreadTurn,
    abortAllTurns,
    cancelPendingStreamFlush,
    getSendingThreadIds: () => new Set(inFlightLocks),
  };
}

export interface UseTurnSubmissionParams {
  readonly mountedRef: MutableRefObject<boolean>;
  readonly signedIn: boolean;
  readonly activeBundle: CartridgeBundle | null;
  readonly activeThreadIdRef: MutableRefObject<string | null>;
  readonly activeTopicTitle: string;
  readonly learningMap: LearningMapModel;
  readonly models: readonly WorkspaceModelItem[];
  readonly selectedModel: string;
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
  readonly streamingReply: StreamingReply | null;
  readonly streamingMessageId: string | null;
  readonly streamStatusMessage: string | null;
  readonly resetStreamUiState: () => void;
  readonly handleSubmitMessage: (trimmed: string) => Promise<boolean>;
  readonly abortThreadTurn: (threadId: string | null) => void;
  readonly abortAllTurns: () => void;
}

/**
 * React hook wrapper around `createTurnSubmissionController` that exposes
 * per-thread sending state, frame-batched streaming reply state, and stable
 * abort/submit handlers.
 */
export function useTurnSubmission(params: UseTurnSubmissionParams): UseTurnSubmissionResult {
  const [sendingThreadIds, setSendingThreadIds] = useState<ReadonlySet<string>>(() => new Set());
  const [streamingReply, setStreamingReply] = useState<StreamingReply | null>(null);
  const [streamingMessageId, setStreamingMessageId] = useState<string | null>(null);
  const [streamStatusMessage, setStreamStatusMessage] = useState<string | null>(null);

  const paramsRef = useRef<UseTurnSubmissionParams>(params);
  paramsRef.current = params;

  const controllerRef = useRef<TurnSubmissionController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = createTurnSubmissionController({
      isMounted: () => paramsRef.current.mountedRef.current,
      getSignedIn: () => paramsRef.current.signedIn,
      getActiveBundle: () => paramsRef.current.activeBundle,
      activeThreadIdRef: params.activeThreadIdRef,
      getActiveTopicTitle: () => paramsRef.current.activeTopicTitle,
      getLearningMap: () => paramsRef.current.learningMap,
      getModels: () => paramsRef.current.models,
      getSelectedModel: () => paramsRef.current.selectedModel,
      getSelectedNodeId: () => paramsRef.current.selectedNodeId,
      setThreads: (updater) => paramsRef.current.setThreads(updater),
      setActiveThreadId: (next) => paramsRef.current.setActiveThreadId(next),
      setActiveTopicTitle: (next) => paramsRef.current.setActiveTopicTitle(next),
      setMessages: (updater) => paramsRef.current.setMessages(updater),
      setLastRequestId: (next) => paramsRef.current.setLastRequestId(next),
      setExportStatus: (next) => paramsRef.current.setExportStatus(next),
      setWorkspaceError: (next) => paramsRef.current.setWorkspaceError(next),
      setStreamingReply,
      setStreamingMessageId,
      setStreamStatusMessage,
      onSendingThreadIdsChange: setSendingThreadIds,
      onRefreshCredits: () => paramsRef.current.onRefreshCredits(),
    });
  }

  const resetStreamUiState = useCallback((): void => {
    controllerRef.current?.cancelPendingStreamFlush();
    setStreamingReply(null);
    setStreamingMessageId(null);
    setStreamStatusMessage(null);
  }, []);

  const handleSubmitMessage = useCallback(
    (trimmed: string): Promise<boolean> => controllerRef.current!.submitMessage(trimmed),
    [],
  );

  const abortThreadTurn = useCallback((threadId: string | null): void => {
    controllerRef.current?.abortThreadTurn(threadId);
  }, []);

  const abortAllTurns = useCallback((): void => {
    controllerRef.current?.abortAllTurns();
  }, []);

  return {
    sendingThreadIds,
    streamingReply,
    streamingMessageId,
    streamStatusMessage,
    resetStreamUiState,
    handleSubmitMessage,
    abortThreadTurn,
    abortAllTurns,
  };
}
