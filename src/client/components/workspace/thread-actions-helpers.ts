import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { apiFetch } from "../../api.js";
import type { WorkspaceMessage } from "../../workspace-state.js";
import {
  parseCreditsSummary,
  type CreditsSummary,
  type ThreadCompactionSummary,
  type ThreadSummary,
} from "./parsers.js";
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

export interface ThreadDetailMessageRecord {
  readonly id: string;
  readonly role: string;
  readonly contentText: string;
  readonly createdAt: number;
}

export function toWorkspaceMessages(
  messages: readonly ThreadDetailMessageRecord[],
): WorkspaceMessage[] {
  return messages.map((m) => ({
    id: m.id,
    role: m.role === "user" ? "user" : m.role === "assistant" ? "assistant" : "system",
    text: m.contentText,
    createdAtMs: m.createdAt,
  }));
}

export interface ThreadActionsControllerDeps {
  readonly apiFetchImpl?: typeof apiFetch | undefined;
  readonly isMounted: () => boolean;
  readonly getSignedIn: () => boolean;
  readonly activeThreadIdRef: MutableRefObject<string | null>;
  readonly getThreads: () => readonly ThreadSummary[];
  readonly getWorkspacePrefetch: () => WorkspacePrefetch | null;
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
  readonly setRenaming: (next: boolean) => void;
  readonly setRenameError: (next: string | null) => void;
  readonly setDeletingThread: (next: boolean) => void;
  readonly setDeleteThreadError: (next: string | null) => void;
  readonly setImporting: (next: boolean) => void;
  readonly setSearchNote: (next: string | null) => void;
  readonly setActiveCompaction: (next: ThreadCompactionSummary | null) => void;
  readonly setHasMoreMessages: (next: boolean) => void;
  readonly setLoadingEarlier: (next: boolean) => void;
  readonly requestViewReset: () => void;
  readonly requestComposerText: (text: string) => void;
  readonly clearGitSnapshot: () => void;
  readonly abortThreadTurn: (threadId: string | null) => void;
  readonly abortAllTurns: () => void;
  readonly resetStreamUiState: () => void;
}

export interface ThreadActionsController {
  readonly resetThreadLocalState: () => void;
  readonly dispose: () => void;
  readonly handleOpenThread: (threadId: string) => Promise<boolean>;
  readonly handleLoadEarlierMessages: () => Promise<void>;
  readonly handleSearchTranscript: (query: string) => Promise<void>;
  readonly handleRenameThread: (rawTitle: string) => Promise<boolean>;
  readonly handleDeleteThread: () => Promise<boolean>;
  readonly handleImportJsonFile: (file: File) => Promise<void>;
}

export interface ThreadActionRuntime {
  openAbort: AbortController | null;
  openSeq: number;
  earlierAbort: AbortController | null;
  earlierSeq: number;
  searchAbort: AbortController | null;
  searchSeq: number;
  renameAbort: AbortController | null;
  renameSeq: number;
  deleteAbort: AbortController | null;
  deleteSeq: number;
  importAbort: AbortController | null;
  importSeq: number;
  loadingEarlierLock: boolean;
  renamingLock: boolean;
  deletingLock: boolean;
  importingLock: boolean;
  hasMoreMessages: boolean;
  nextBeforeCursor: string | null;
  readonly fetchApi: typeof apiFetch;
  readonly updateThreadsAndSync: (
    transform: (prev: readonly ThreadSummary[]) => readonly ThreadSummary[],
  ) => void;
  readonly resetThreadLocalState: () => void;
  readonly dispose: () => void;
}

/**
 * Allocates mutable abort/sequence/lock runtime state and shared lifecycle
 * helpers for `createThreadActionsController`.
 */
export function createThreadActionRuntime(deps: ThreadActionsControllerDeps): ThreadActionRuntime {
  const rt: ThreadActionRuntime = {
    openAbort: null,
    openSeq: 0,
    earlierAbort: null,
    earlierSeq: 0,
    searchAbort: null,
    searchSeq: 0,
    renameAbort: null,
    renameSeq: 0,
    deleteAbort: null,
    deleteSeq: 0,
    importAbort: null,
    importSeq: 0,
    loadingEarlierLock: false,
    renamingLock: false,
    deletingLock: false,
    importingLock: false,
    hasMoreMessages: false,
    nextBeforeCursor: null,
    fetchApi: deps.apiFetchImpl ?? apiFetch,
    updateThreadsAndSync(transform) {
      const nextForParent = deps.onThreadsLoaded !== undefined ? transform(deps.getThreads()) : null;
      deps.setThreads((prev) => transform(prev));
      if (nextForParent !== null) {
        deps.onThreadsLoaded?.(nextForParent);
      }
    },
    resetThreadLocalState() {
      abortAllControllers();
      if (!deps.isMounted()) return;
      deps.setRenaming(false);
      deps.setRenameError(null);
      deps.setDeletingThread(false);
      deps.setDeleteThreadError(null);
      deps.setImporting(false);
      deps.setSearchNote(null);
      deps.setActiveCompaction(null);
      deps.setHasMoreMessages(false);
      deps.setLoadingEarlier(false);
      deps.resetStreamUiState();
      deps.clearGitSnapshot();
    },
    dispose() {
      abortAllControllers();
    },
  };

  function abortAllControllers(): void {
    rt.openSeq += 1;
    rt.earlierSeq += 1;
    rt.searchSeq += 1;
    rt.renameSeq += 1;
    rt.deleteSeq += 1;
    rt.importSeq += 1;
    rt.openAbort?.abort();
    rt.openAbort = null;
    rt.earlierAbort?.abort();
    rt.earlierAbort = null;
    rt.searchAbort?.abort();
    rt.searchAbort = null;
    rt.renameAbort?.abort();
    rt.renameAbort = null;
    rt.deleteAbort?.abort();
    rt.deleteAbort = null;
    rt.importAbort?.abort();
    rt.importAbort = null;
    rt.loadingEarlierLock = false;
    rt.renamingLock = false;
    rt.deletingLock = false;
    rt.importingLock = false;
    rt.hasMoreMessages = false;
    rt.nextBeforeCursor = null;
    deps.abortAllTurns();
  }

  return rt;
}
