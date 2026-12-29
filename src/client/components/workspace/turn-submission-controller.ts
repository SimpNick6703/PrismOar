import { apiFetch } from "../../api.js";
import { formatSubmitError, rollbackFailedMessage } from "../../workspace-state.js";
import { parseThreadSummary } from "./parsers.js";
import { createStreamFlushScheduler } from "./turn-stream-flush.js";
import { streamWorkspaceTurn } from "./turn-stream.js";
import {
  buildLocalSignedOutMessages,
  buildTurnStreamPayload,
  isAbortLikeError,
  PENDING_THREAD_LOCK_KEY,
  reconcileCompletedTurnMessages,
  type StreamingReply,
  type TurnSubmissionController,
  type TurnSubmissionControllerDeps,
} from "./turn-submission-helpers.js";

export {
  PENDING_THREAD_LOCK_KEY,
  type StreamingReply,
  type TurnSubmissionController,
  type TurnSubmissionControllerDeps,
};

/**
 * Creates a pure, framework-agnostic turn submission controller with:
 * - Per-thread `Map<string, AbortController>` cancellation
 * - Synchronous `Set<string>` ref lock (including `PENDING_THREAD_LOCK_KEY`)
 * - Submission-token-gated teardown and animation-frame flush scheduling
 * - Optimistic user message ID reconciliation with `start.userMessageId`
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

  const clearStreamUi = (clearStatus: boolean): void => {
    deps.setStreamingReply(null);
    deps.setStreamingMessageId(null);
    if (clearStatus) {
      deps.setStreamStatusMessage(null);
    }
  };

  const flushScheduler = createStreamFlushScheduler({
    isMounted: deps.isMounted,
    activeThreadIdRef: deps.activeThreadIdRef,
    isTokenCurrent: (threadId, token) => submissionTokens.get(threadId) === token,
    ...(deps.requestFrame !== undefined ? { requestFrame: deps.requestFrame } : {}),
    ...(deps.cancelFrame !== undefined ? { cancelFrame: deps.cancelFrame } : {}),
    onCommitFlush: (next) => {
      deps.setStreamingMessageId(next.id);
      deps.setStreamStatusMessage("Assistant is responding");
      deps.setStreamingReply({
        id: next.id,
        text: next.getText(),
        createdAtMs: next.createdAtMs,
      });
    },
  });

  const publishSending = (): void => {
    if (deps.isMounted()) {
      deps.onSendingThreadIdsChange(new Set(inFlightLocks));
    }
  };

  const abortThreadTurn = (threadId: string | null): void => {
    const key = threadId ?? PENDING_THREAD_LOCK_KEY;
    flushScheduler.cancelForThread(key);
    const controller = activeControllers.get(key);
    const hadLock = inFlightLocks.has(key);
    activeControllers.delete(key);
    submissionTokens.delete(key);
    inFlightLocks.delete(key);
    controller?.abort();
    if (deps.isMounted() && (deps.activeThreadIdRef.current ?? PENDING_THREAD_LOCK_KEY) === key) {
      clearStreamUi(true);
    }
    if (hadLock || controller !== undefined) {
      publishSending();
    }
  };

  const abortAllTurns = (): void => {
    flushScheduler.cancelAll();
    const controllers = Array.from(activeControllers.values());
    const hadAny = inFlightLocks.size > 0 || controllers.length > 0;
    activeControllers.clear();
    submissionTokens.clear();
    inFlightLocks.clear();
    for (const controller of controllers) {
      controller.abort();
    }
    if (deps.isMounted()) {
      clearStreamUi(true);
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
        deps.setMessages((prev) => [...prev, ...buildLocalSignedOutMessages(trimmed, now)]);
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
    const ownsCurrentSubmission = (): boolean => submissionTokens.get(lockKey) === token;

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
        if (!deps.isMounted() || currentController.signal.aborted || !ownsCurrentSubmission()) {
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

      const pendingAttachment = deps.getAttachmentContext?.() ?? null;
      const payload = buildTurnStreamPayload({
        message: trimmed,
        selectedModel: deps.getSelectedModel(),
        reasoningEffort: deps.getReasoningEffort?.(),
        attachmentContext: pendingAttachment,
        models: deps.getModels(),
        selectedNodeId: deps.getSelectedNodeId(),
        learningMap: deps.getLearningMap(),
        activeTopicTitle: deps.getActiveTopicTitle(),
      });
      let assistantMsgId = `a-stream-${now}`;
      let assistantCreatedAtMs = now;
      let bufferedAssistantText = "";

      const flushStreamingReply = (): void => {
        if (
          !deps.isMounted() ||
          streamController.signal.aborted ||
          !ownsCurrentSubmission() ||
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
        payload,
        {
          onStart: (start) => {
            if (!deps.isMounted() || streamController.signal.aborted || !ownsCurrentSubmission()) {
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
            flushScheduler.cancelAll();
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
              !ownsCurrentSubmission() ||
              deps.activeThreadIdRef.current !== activeThreadId
            ) {
              return;
            }
            bufferedAssistantText += deltaText;
            flushScheduler.schedule(
              {
                threadId: activeThreadId,
                token,
                signal: streamController.signal,
                id: assistantMsgId,
                createdAtMs: assistantCreatedAtMs,
                getText: () => bufferedAssistantText,
              },
              flushStreamingReply,
            );
          },
        },
        fetch,
        streamController.signal,
      );

      flushScheduler.cancelForTurn(activeThreadId, token);
      if (!deps.isMounted() || !ownsCurrentSubmission()) {
        return false;
      }
      const stillSameThread = deps.activeThreadIdRef.current === activeThreadId;

      if (streamResult.kind === "aborted") {
        if (stillSameThread) {
          clearStreamUi(true);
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
          clearStreamUi(false);
          deps.setMessages((prev) =>
            reconcileCompletedTurnMessages(prev, reconciledUserId, streamResult.data),
          );
          deps.setActiveTopicTitle(nextTitle);
          if (pendingAttachment !== null && pendingAttachment.trim().length > 0) {
            deps.onConsumeAttachment?.();
          }
          deps.setStreamStatusMessage("Assistant response complete");
        }
        succeeded = true;
      } else if (stillSameThread) {
        const failedUserId = currentUserMsgId;
        clearStreamUi(false);
        if (failedUserId !== null) {
          deps.setMessages((prev) => rollbackFailedMessage(prev, failedUserId));
        }
        deps.setWorkspaceError(streamResult.message);
        deps.setStreamStatusMessage("Assistant response failed");
      }

      deps.onRefreshCredits();
      return succeeded;
    } catch (err: unknown) {
      if (boundThreadId !== null) {
        flushScheduler.cancelForTurn(boundThreadId, token);
      }
      const isOwner = ownsCurrentSubmission();
      if (!deps.isMounted() || isAbortLikeError(err, currentController.signal)) {
        if (deps.isMounted() && isOwner && deps.activeThreadIdRef.current === boundThreadId) {
          clearStreamUi(true);
        }
        return false;
      }
      if (isOwner && deps.activeThreadIdRef.current === boundThreadId) {
        const failedUserId = currentUserMsgId;
        clearStreamUi(false);
        if (failedUserId !== null) {
          deps.setMessages((prev) => rollbackFailedMessage(prev, failedUserId));
        }
        deps.setWorkspaceError(formatSubmitError(err, "Network error while sending message."));
        deps.setStreamStatusMessage("Assistant response failed");
      }
      return false;
    } finally {
      const isOwner = ownsCurrentSubmission();
      if (boundThreadId !== null) {
        flushScheduler.cancelForTurn(boundThreadId, token);
      }
      if (isOwner) {
        submissionTokens.delete(lockKey);
        activeControllers.delete(lockKey);
        inFlightLocks.delete(lockKey);
        publishSending();
        if (
          deps.isMounted() &&
          boundThreadId !== null &&
          deps.activeThreadIdRef.current === boundThreadId
        ) {
          clearStreamUi(false);
        }
      }
    }
  };

  return {
    submitMessage,
    abortThreadTurn,
    abortAllTurns,
    cancelPendingStreamFlush: flushScheduler.cancelAll,
    getSendingThreadIds: () => new Set(inFlightLocks),
  };
}
