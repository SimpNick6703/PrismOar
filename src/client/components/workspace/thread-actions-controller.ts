import { isAbortError } from "../../api.js";
import { formatSubmitError } from "../../workspace-state.js";
import {
  normalizeThreadImportPayload,
  parseThreadDeletedResult,
  parseThreadDetail,
  parseThreadImportResult,
  parseThreadSummaries,
  parseThreadUpdatedResult,
  parseTranscriptSearchHits,
} from "./parsers.js";
import {
  createCreditsRefresher,
  createThreadActionRuntime,
  toWorkspaceMessages,
  type ThreadActionsController,
  type ThreadActionsControllerDeps,
} from "./thread-actions-helpers.js";

export {
  createCreditsRefresher,
  type ThreadActionsController,
  type ThreadActionsControllerDeps,
};

/**
 * Pure controller orchestrating workspace thread CRUD, cursor pagination,
 * transcript search, and JSON import with synchronous locks, AbortController
 * cancellation, monotonic sequence tokens, and mount-safe state transitions.
 */
export function createThreadActionsController(
  deps: ThreadActionsControllerDeps,
): ThreadActionsController {
  const rt = createThreadActionRuntime(deps);
  const isInactive = (signal: AbortSignal, seq: number, currentSeq: number): boolean =>
    !deps.isMounted() || signal.aborted || seq !== currentSeq;

  async function handleOpenThread(threadId: string): Promise<boolean> {
    if (deps.activeThreadIdRef.current !== threadId) {
      deps.abortThreadTurn(deps.activeThreadIdRef.current);
    }
    rt.openAbort?.abort();
    rt.earlierAbort?.abort();
    rt.earlierAbort = null;
    rt.earlierSeq += 1;
    if (rt.loadingEarlierLock) {
      rt.loadingEarlierLock = false;
      if (deps.isMounted()) deps.setLoadingEarlier(false);
    }
    const controller = new AbortController();
    rt.openAbort = controller;
    const seq = ++rt.openSeq;

    try {
      const prefetched =
        deps.getWorkspacePrefetch()?.consumeThreadDetail(threadId, parseThreadDetail) ?? null;
      const res =
        prefetched !== null
          ? await prefetched
          : await rt.fetchApi(`/api/threads/${encodeURIComponent(threadId)}`, parseThreadDetail, {
              signal: controller.signal,
            });
      if (isInactive(controller.signal, seq, rt.openSeq)) return false;
      if (res.ok && res.envelope?.data) {
        const detail = res.envelope.data;
        deps.activeThreadIdRef.current = threadId;
        deps.setActiveThreadId(threadId);
        deps.setUsingStarterPreview(false);
        deps.setActiveTopicTitle(detail.thread.title);
        deps.setLastRequestId(res.envelope.requestId);
        deps.setExportStatus(null);
        deps.setRenameError(null);
        deps.setDeleteThreadError(null);
        deps.setSearchNote(null);
        deps.clearGitSnapshot();
        deps.setActiveCompaction(detail.compaction ?? null);
        rt.hasMoreMessages = detail.pagination?.hasMore ?? false;
        rt.nextBeforeCursor = detail.pagination?.nextBefore ?? null;
        deps.setHasMoreMessages(rt.hasMoreMessages);
        deps.setLoadingEarlier(false);
        deps.resetStreamUiState();
        deps.requestViewReset();
        deps.setMessages(toWorkspaceMessages(detail.messages));
        return true;
      }
      deps.setLastRequestId(res.envelope?.requestId ?? null);
      deps.setExportStatus(res.envelope?.message ?? "Could not open thread.");
      if (res.status === 404) {
        rt.updateThreadsAndSync((prev) => prev.filter((t) => t.id !== threadId));
        if (deps.activeThreadIdRef.current === threadId) {
          deps.activeThreadIdRef.current = null;
          deps.setActiveThreadId(null);
          rt.resetThreadLocalState();
          deps.setMessages([]);
        }
      }
      return false;
    } catch (err: unknown) {
      if (isInactive(controller.signal, seq, rt.openSeq) || isAbortError(err, controller.signal)) {
        return false;
      }
      deps.setExportStatus(formatSubmitError(err, "Could not open thread."));
      return false;
    } finally {
      if (rt.openAbort === controller) rt.openAbort = null;
    }
  }

  async function handleLoadEarlierMessages(): Promise<void> {
    const targetThreadId = deps.activeThreadIdRef.current;
    const cursor = rt.nextBeforeCursor;
    if (
      !deps.getSignedIn() ||
      targetThreadId === null ||
      !rt.hasMoreMessages ||
      cursor === null ||
      rt.loadingEarlierLock
    ) {
      return;
    }
    rt.loadingEarlierLock = true;
    rt.earlierAbort?.abort();
    const controller = new AbortController();
    rt.earlierAbort = controller;
    const seq = ++rt.earlierSeq;
    const isStale = (): boolean =>
      !deps.isMounted() ||
      controller.signal.aborted ||
      seq !== rt.earlierSeq ||
      deps.activeThreadIdRef.current !== targetThreadId;
    deps.setLoadingEarlier(true);

    try {
      const res = await rt.fetchApi(
        `/api/threads/${encodeURIComponent(targetThreadId)}?before=${encodeURIComponent(cursor)}&limit=50`,
        parseThreadDetail,
        { signal: controller.signal },
      );
      if (isStale()) return;
      if (res.ok && res.envelope?.data) {
        const detail = res.envelope.data;
        const olderMessages = toWorkspaceMessages(detail.messages);
        deps.setMessages((prev) => {
          const seen = new Set(prev.map((m) => m.id));
          return [...olderMessages.filter((m) => !seen.has(m.id)), ...prev];
        });
        rt.hasMoreMessages = detail.pagination?.hasMore ?? false;
        rt.nextBeforeCursor = detail.pagination?.nextBefore ?? null;
        deps.setHasMoreMessages(rt.hasMoreMessages);
      } else {
        deps.setWorkspaceError(res.envelope?.message ?? "Could not load earlier messages.");
      }
    } catch (err: unknown) {
      if (isStale() || isAbortError(err, controller.signal)) return;
      deps.setWorkspaceError(formatSubmitError(err, "Network error while loading earlier messages."));
    } finally {
      if (rt.earlierAbort === controller) rt.earlierAbort = null;
      if (seq === rt.earlierSeq) {
        rt.loadingEarlierLock = false;
        if (deps.isMounted()) deps.setLoadingEarlier(false);
      }
    }
  }

  async function handleSearchTranscript(query: string): Promise<void> {
    const targetThreadId = deps.activeThreadIdRef.current;
    if (!deps.getSignedIn() || targetThreadId === null || query.trim().length === 0) {
      deps.setSearchNote("Open a saved thread first.");
      return;
    }
    rt.searchAbort?.abort();
    const controller = new AbortController();
    rt.searchAbort = controller;
    const seq = ++rt.searchSeq;
    const isStale = (): boolean =>
      !deps.isMounted() ||
      controller.signal.aborted ||
      seq !== rt.searchSeq ||
      deps.activeThreadIdRef.current !== targetThreadId;

    try {
      const res = await rt.fetchApi(
        `/api/threads/${encodeURIComponent(targetThreadId)}/transcript/search?q=${encodeURIComponent(query.trim())}`,
        parseTranscriptSearchHits,
        { signal: controller.signal },
      );
      if (isStale()) return;
      deps.setSearchNote(
        res.ok && res.envelope?.data ? `${res.envelope.data.length} match(es)` : "Search unavailable.",
      );
    } catch (err: unknown) {
      if (isStale() || isAbortError(err, controller.signal)) return;
      deps.setSearchNote("Search unavailable.");
    } finally {
      if (rt.searchAbort === controller) rt.searchAbort = null;
    }
  }

  async function handleRenameThread(rawTitle: string): Promise<boolean> {
    const targetThreadId = deps.activeThreadIdRef.current;
    if (!deps.getSignedIn() || targetThreadId === null || rt.renamingLock) return false;
    const trimmed = rawTitle.trim();
    if (trimmed.length === 0) {
      deps.setRenameError("Thread title cannot be empty.");
      return false;
    }
    rt.renamingLock = true;
    rt.renameAbort?.abort();
    const controller = new AbortController();
    rt.renameAbort = controller;
    const seq = ++rt.renameSeq;
    deps.setRenaming(true);
    deps.setRenameError(null);
    try {
      const res = await rt.fetchApi(
        `/api/threads/${encodeURIComponent(targetThreadId)}`,
        parseThreadUpdatedResult,
        { method: "PATCH", body: JSON.stringify({ title: trimmed }), signal: controller.signal },
      );
      if (isInactive(controller.signal, seq, rt.renameSeq)) return false;
      const stillSameThread = deps.activeThreadIdRef.current === targetThreadId;
      if (stillSameThread) deps.setLastRequestId(res.envelope?.requestId ?? null);
      if (res.ok && res.envelope?.data?.updated === true) {
        const nextTitle = res.envelope.data.title ?? trimmed;
        rt.updateThreadsAndSync((prev) =>
          prev.map((t) => (t.id === targetThreadId ? { ...t, title: nextTitle } : t)),
        );
        if (stillSameThread) deps.setActiveTopicTitle(nextTitle);
        return true;
      }
      if (res.status === 404) {
        rt.updateThreadsAndSync((prev) => prev.filter((t) => t.id !== targetThreadId));
        if (stillSameThread) {
          deps.activeThreadIdRef.current = null;
          deps.setActiveThreadId(null);
          rt.resetThreadLocalState();
          deps.setMessages([]);
          deps.setRenameError("Thread no longer exists.");
        }
        return false;
      }
      if (stillSameThread) deps.setRenameError(res.envelope?.message ?? "Could not rename thread.");
      return false;
    } catch (err: unknown) {
      if (isInactive(controller.signal, seq, rt.renameSeq) || isAbortError(err, controller.signal)) {
        return false;
      }
      if (deps.activeThreadIdRef.current === targetThreadId) {
        deps.setRenameError(formatSubmitError(err, "Network error while renaming thread."));
      }
      return false;
    } finally {
      if (rt.renameAbort === controller) rt.renameAbort = null;
      if (seq === rt.renameSeq) {
        rt.renamingLock = false;
        if (deps.isMounted()) deps.setRenaming(false);
      }
    }
  }

  async function handleDeleteThread(): Promise<boolean> {
    const targetId = deps.activeThreadIdRef.current;
    if (!deps.getSignedIn() || targetId === null || rt.deletingLock) return false;
    rt.deletingLock = true;
    deps.abortThreadTurn(targetId);
    rt.deleteAbort?.abort();
    const controller = new AbortController();
    rt.deleteAbort = controller;
    const seq = ++rt.deleteSeq;
    deps.setDeletingThread(true);
    deps.setDeleteThreadError(null);
    try {
      const res = await rt.fetchApi(
        `/api/threads/${encodeURIComponent(targetId)}`,
        parseThreadDeletedResult,
        { method: "DELETE", signal: controller.signal },
      );
      if (isInactive(controller.signal, seq, rt.deleteSeq)) return false;
      const stillSameThread = deps.activeThreadIdRef.current === targetId;
      if (stillSameThread) deps.setLastRequestId(res.envelope?.requestId ?? null);
      if ((res.ok && res.envelope?.data?.deleted === true) || res.status === 404) {
        rt.updateThreadsAndSync((prev) => prev.filter((t) => t.id !== targetId));
        if (stillSameThread) {
          deps.activeThreadIdRef.current = null;
          deps.setActiveThreadId(null);
          deps.setUsingStarterPreview(false);
          deps.setActiveTopicTitle("New learning goal");
          deps.setSelectedNodeId("node-start");
          rt.resetThreadLocalState();
          deps.requestViewReset();
          deps.requestComposerText("");
          deps.setMessages([{
            id: `deleted-${Date.now()}`,
            role: "system",
            text: "Thread deleted. Type a new topic below to start another path.",
            createdAtMs: Date.now(),
          }]);
          deps.setExportStatus(res.status === 404 ? "Thread was already removed." : "Thread deleted.");
        }
        return true;
      }
      if (stillSameThread) deps.setDeleteThreadError(res.envelope?.message ?? "Could not delete thread.");
      return false;
    } catch (err: unknown) {
      if (isInactive(controller.signal, seq, rt.deleteSeq) || isAbortError(err, controller.signal)) {
        return false;
      }
      if (deps.activeThreadIdRef.current === targetId) {
        deps.setDeleteThreadError(formatSubmitError(err, "Network error while deleting thread."));
      }
      return false;
    } finally {
      if (rt.deleteAbort === controller) rt.deleteAbort = null;
      if (seq === rt.deleteSeq) {
        rt.deletingLock = false;
        if (deps.isMounted()) deps.setDeletingThread(false);
      }
    }
  }

  async function handleImportJsonFile(file: File): Promise<void> {
    if (!deps.getSignedIn() || rt.importingLock) return;
    if (file.size > 512_000) {
      deps.setWorkspaceError("Import JSON file must be 512 KB or smaller.");
      return;
    }
    rt.importingLock = true;
    rt.importAbort?.abort();
    const controller = new AbortController();
    rt.importAbort = controller;
    const seq = ++rt.importSeq;
    const isStale = (): boolean =>
      !deps.isMounted() || controller.signal.aborted || seq !== rt.importSeq;

    deps.setImporting(true);
    deps.setWorkspaceError(null);
    deps.setExportStatus(null);
    try {
      const rawText = await file.text();
      if (isStale()) return;
      const normalized = normalizeThreadImportPayload(rawText);
      if (!normalized.ok) {
        deps.setWorkspaceError(normalized.message);
        return;
      }
      const res = await rt.fetchApi("/api/threads/import-json", parseThreadImportResult, {
        method: "POST",
        body: normalized.payloadJson,
        signal: controller.signal,
      });
      if (isStale()) return;
      deps.setLastRequestId(res.envelope?.requestId ?? null);
      if (!res.ok || !res.envelope?.data) {
        deps.setWorkspaceError(res.envelope?.message ?? "Could not import thread JSON.");
        return;
      }
      const imported = res.envelope.data;
      const listRes = await rt.fetchApi("/api/threads", parseThreadSummaries, {
        signal: controller.signal,
      });
      if (isStale()) return;
      if (listRes.ok && listRes.envelope?.data) {
        deps.setThreads(listRes.envelope.data);
        deps.onThreadsLoaded?.(listRes.envelope.data);
      }
      const opened = await handleOpenThread(imported.id);
      if (isStale() || !opened || deps.activeThreadIdRef.current !== imported.id) return;
      deps.setExportStatus(
        imported.deduplicated
          ? "Thread already imported; opened existing copy."
          : "Imported thread JSON.",
      );
    } catch (err: unknown) {
      if (isStale() || isAbortError(err, controller.signal)) return;
      deps.setWorkspaceError(formatSubmitError(err, "Failed to import thread JSON."));
    } finally {
      if (rt.importAbort === controller) rt.importAbort = null;
      if (seq === rt.importSeq) {
        rt.importingLock = false;
        if (deps.isMounted()) deps.setImporting(false);
      }
    }
  }

  return {
    resetThreadLocalState: rt.resetThreadLocalState,
    dispose: rt.dispose,
    handleOpenThread,
    handleLoadEarlierMessages,
    handleSearchTranscript,
    handleRenameThread,
    handleDeleteThread,
    handleImportJsonFile,
  };
}
