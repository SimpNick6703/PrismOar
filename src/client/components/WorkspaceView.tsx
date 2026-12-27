import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import type { CartridgeBundle } from "../../shared/cartridge-schema.js";
import type { DocIntelProviderId } from "../../shared/doc-intel.js";
import { buildLearningMap, buildStarterLearningMap } from "../../shared/learning-map.js";
import { parseLiteral, parseRecord } from "../../shared/runtime-guards.js";
import { apiFetch } from "../api.js";
import { useDisclosureFocus, usePairedToggleFocus } from "../focus-management.js";
import {
  formatSubmitError,
  resolveModelsRefreshFailure,
  resolveSelectedModel,
  rollbackFailedMessage,
  type WorkspaceMessage,
  type WorkspaceModelItem,
} from "../workspace-state.js";
import { LiveAnnouncer } from "./LiveAnnouncer.js";
import { ChatPane } from "./workspace/ChatPane.js";
import { DocIntelPanel } from "./workspace/DocIntelPanel.js";
import {
  buildThreadExportFiles,
  finalizeGitExportHead,
  parseGitExportPrepareResult,
  type GitSnapshotState,
} from "./workspace/git-export.js";
import { GitSnapshotPanel } from "./workspace/GitSnapshotPanel.js";
import { LearningMapCanvas } from "./workspace/LearningMapCanvas.js";
import {
  computeMapLayout,
  LAST_MODEL_STORAGE_KEY,
  normalizeThreadImportPayload,
  parseCreditsSummary,
  parseModelsResponse,
  parseThreadDeletedResult,
  parseThreadDetail,
  parseThreadImportResult,
  parseThreadSummaries,
  parseThreadSummary,
  parseThreadUpdatedResult,
  parseTranscriptSearchHits,
  parseTurnResponse,
  SHOW_PROVISIONED_STORAGE_KEY,
  type CreditsSummary,
  type Orientation,
  type PrefillRequest,
  type ThreadSummary,
  type WorkspaceViewProps,
} from "./workspace/parsers.js";
import { StarterNotesPanel } from "./workspace/StarterNotesPanel.js";
import { ThreadSidebar } from "./workspace/ThreadSidebar.js";
import { useDocIntel } from "./workspace/useDocIntel.js";
import { WorkspaceToolbar } from "./workspace/WorkspaceToolbar.js";

const parseDocProviderLiteral = parseLiteral<DocIntelProviderId>("sarvam", "azure");

function parsePreferredDocProvider(value: unknown): DocIntelProviderId | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  return parseDocProviderLiteral(rec["docIntelProvider"]);
}

export type { ThreadSummary } from "./workspace/parsers.js";

/**
 * Interactive state-machine Learning Map + Chat Workspace:
 * - Dynamic LR (graph top / chat bottom) and TD (graph left / chat right) orientation
 * - Wheel zoom and click-drag pan across the live state-machine graph
 * - Collapsible left threads sidebar and collapsible chat panel
 * - Real topic-relevant Start -> Checkpoints -> Goal map with dotted detour branches
 * - Safe Markdown rendering for LLM responses
 */
export function WorkspaceView({
  starters,
  activeBundle,
  onSelectBundle,
  signedIn = false,
  initialThreadId = null,
  pendingTopic = null,
  onSignInClick,
  onClearLaunchState,
  initialThreads,
  threadsLoaded = false,
  onThreadsLoaded,
}: WorkspaceViewProps): ReactElement {
  const [orientation, setOrientation] = useState<Orientation>("LR");
  const [leftCollapsed, setLeftCollapsed] = useState<boolean>(() =>
    typeof window !== "undefined" && typeof window.innerWidth === "number"
      ? window.innerWidth < 768
      : false,
  );
  const [chatCollapsed, setChatCollapsed] = useState(false);
  const [starterFilesOpen, setStarterFilesOpen] = useState(false);
  const [selectedFilePath, setSelectedFilePath] = useState<string>(
    () =>
      activeBundle.files.find((f) => f.path.endsWith(".md"))?.path ??
      activeBundle.files[0]?.path ??
      "",
  );
  const [usingStarterPreview, setUsingStarterPreview] = useState<boolean>(
    () => pendingTopic === null && initialThreadId === null,
  );
  const [selectedNodeId, setSelectedNodeId] = useState<string>(
    () => activeBundle.graph.nodes[0]?.id ?? "node-start",
  );
  const [prefillRequest, setPrefillRequest] = useState<PrefillRequest | null>(null);
  const [viewResetKey, setViewResetKey] = useState(0);
  const [searchNote, setSearchNote] = useState<string | null>(null);
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [lastRequestId, setLastRequestId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [deletingThread, setDeletingThread] = useState(false);
  const [deleteThreadError, setDeleteThreadError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [preparingGitSnapshot, setPreparingGitSnapshot] = useState(false);
  const [gitSnapshot, setGitSnapshot] = useState<GitSnapshotState | null>(null);
  const [finalizingGitHead, setFinalizingGitHead] = useState(false);
  const [gitFinalizeError, setGitFinalizeError] = useState<string | null>(null);
  const [docIntelOpen, setDocIntelOpen] = useState(false);
  const [docIntelProvider, setDocIntelProvider] = useState<DocIntelProviderId>("sarvam");
  const docIntel = useDocIntel();
  const showThreadsButtonRef = useRef<HTMLButtonElement | null>(null);
  const hideThreadsButtonRef = useRef<HTMLButtonElement | null>(null);
  const showChatButtonRef = useRef<HTMLButtonElement | null>(null);
  const hideChatButtonRef = useRef<HTMLButtonElement | null>(null);
  const docIntelButtonRef = useRef<HTMLButtonElement | null>(null);
  const exportSummaryRef = useRef<HTMLElement | null>(null);

  const threadsFocus = usePairedToggleFocus({
    collapsed: leftCollapsed,
    showButtonRef: showThreadsButtonRef,
    hideButtonRef: hideThreadsButtonRef,
  });
  const chatFocus = usePairedToggleFocus({
    collapsed: chatCollapsed,
    showButtonRef: showChatButtonRef,
    hideButtonRef: hideChatButtonRef,
  });
  const docIntelFocus = useDisclosureFocus({
    open: docIntelOpen,
    triggerRef: docIntelButtonRef,
  });
  const gitSnapshotFocus = useDisclosureFocus({
    open: gitSnapshot !== null,
    triggerRef: exportSummaryRef,
  });
  const [threads, setThreads] = useState<readonly ThreadSummary[]>(() => initialThreads ?? []);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [activeTopicTitle, setActiveTopicTitle] = useState<string>(activeBundle.title);
  const [models, setModels] = useState<readonly WorkspaceModelItem[]>([]);
  const [selectedModel, setSelectedModel] = useState<string>(() => {
    try {
      return window.localStorage.getItem(LAST_MODEL_STORAGE_KEY) ?? "sarvam-105b";
    } catch {
      return "sarvam-105b";
    }
  });
  const selectedModelRef = useRef<string>(selectedModel);
  selectedModelRef.current = selectedModel;
  const [credits, setCredits] = useState<CreditsSummary | null>(null);
  const [messages, setMessages] = useState<readonly WorkspaceMessage[]>([
    {
      id: "init-1",
      role: "system",
      text: signedIn
        ? `Ready to explore "${activeBundle.title}". Send a message below to build checkpoints from your start point toward your goal.`
        : `Previewing "${activeBundle.title}". Guest mode records notes locally; sign in for live AI replies and automatic checkpoints.`,
      createdAtMs: Date.now(),
    },
  ]);

  useEffect(() => {
    if (threadsLoaded && initialThreads !== undefined) {
      setThreads(initialThreads);
    }
  }, [threadsLoaded, initialThreads]);

  const requestViewReset = useCallback((): void => {
    setViewResetKey((prev) => prev + 1);
  }, []);

  const requestComposerText = useCallback((text: string): void => {
    setPrefillRequest((prev) => ({ text, version: (prev?.version ?? 0) + 1 }));
  }, []);

  useEffect(() => {
    if (!signedIn) {
      return;
    }
    let cancelled = false;
    async function loadLiveWorkspace(): Promise<void> {
      let includeProvisioned = false;
      try {
        includeProvisioned = window.localStorage.getItem(SHOW_PROVISIONED_STORAGE_KEY) === "true";
      } catch {
        includeProvisioned = false;
      }
      const modelsPath = includeProvisioned ? "/api/models?includeProvisioned=true" : "/api/models";
      try {
        const [thrRes, modRes, credRes, prefRes] = await Promise.all([
          threadsLoaded ? Promise.resolve(null) : apiFetch("/api/threads", parseThreadSummaries),
          apiFetch(modelsPath, parseModelsResponse),
          apiFetch("/api/me/credits", parseCreditsSummary),
          apiFetch("/api/me/preferences", parsePreferredDocProvider),
        ]);
        if (cancelled) {
          return;
        }
        if (thrRes !== null && thrRes.ok && thrRes.envelope?.data) {
          setThreads(thrRes.envelope.data);
          onThreadsLoaded?.(thrRes.envelope.data);
        }
        if (modRes.ok && modRes.envelope?.data?.models) {
          const list = modRes.envelope.data.models;
          setModels(list);
          const resolved = resolveSelectedModel(selectedModelRef.current, list);
          setSelectedModel(resolved.selectedModel);
          if (resolved.shouldPersist) {
            try {
              window.localStorage.setItem(LAST_MODEL_STORAGE_KEY, resolved.selectedModel);
            } catch {
              // Ignore storage errors.
            }
          }
        } else {
          const failed = resolveModelsRefreshFailure(modRes.envelope?.message);
          setModels(failed.models);
          setSelectedModel(failed.selectedModel);
          setWorkspaceError(failed.errorMessage);
        }
        if (credRes.ok && credRes.envelope?.data) {
          setCredits(credRes.envelope.data);
        }
        if (prefRes.ok && prefRes.envelope?.data) {
          setDocIntelProvider(prefRes.envelope.data);
        }
      } catch (err: unknown) {
        if (cancelled) {
          return;
        }
        const failed = resolveModelsRefreshFailure(
          formatSubmitError(err, "Failed to load workspace data."),
        );
        setModels(failed.models);
        setSelectedModel(failed.selectedModel);
        setWorkspaceError(failed.errorMessage);
      }
    }
    void loadLiveWorkspace();
    return () => {
      cancelled = true;
    };
  }, [signedIn, threadsLoaded, onThreadsLoaded]);

  const handleOpenThread = useCallback(
    async (threadId: string): Promise<void> => {
      const res = await apiFetch(`/api/threads/${encodeURIComponent(threadId)}`, parseThreadDetail);
      if (res.ok && res.envelope?.data) {
        setActiveThreadId(threadId);
        setUsingStarterPreview(false);
        setActiveTopicTitle(res.envelope.data.thread.title);
        setLastRequestId(res.envelope.requestId);
        setExportStatus(null);
        setRenameError(null);
        setDeleteThreadError(null);
        setGitSnapshot(null);
        setGitFinalizeError(null);
        requestViewReset();
        setMessages(
          res.envelope.data.messages.map((m) => ({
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
          setActiveThreadId((prev) => (prev === threadId ? null : prev));
        }
      }
    },
    [requestViewReset],
  );

  useEffect(() => {
    if (pendingTopic !== null && pendingTopic.trim().length > 0) {
      requestComposerText(pendingTopic);
      setActiveThreadId(null);
      setUsingStarterPreview(false);
      setActiveTopicTitle(pendingTopic);
      setSelectedNodeId("node-start");
      setRenameError(null);
      setGitSnapshot(null);
      setGitFinalizeError(null);
      requestViewReset();
      setMessages([
        {
          id: `topic-${Date.now()}`,
          role: "system",
          text: signedIn
            ? `Ready to start "${pendingTopic}". Press Send to begin building your checkpoints.`
            : `Ready to start "${pendingTopic}". Guest mode records notes locally; sign in for live AI replies and automatic checkpoints.`,
          createdAtMs: Date.now(),
        },
      ]);
      onClearLaunchState?.();
    } else if (signedIn && initialThreadId !== null) {
      setUsingStarterPreview(false);
      void handleOpenThread(initialThreadId);
      onClearLaunchState?.();
    }
  }, [
    pendingTopic,
    initialThreadId,
    signedIn,
    requestComposerText,
    requestViewReset,
    handleOpenThread,
    onClearLaunchState,
  ]);

  const hasAssistantMessages = useMemo(
    () => messages.some((m) => m.role === "assistant"),
    [messages],
  );

  const learningMap = useMemo(() => {
    if (usingStarterPreview && !hasAssistantMessages && activeBundle.graph.nodes.length > 0) {
      return buildStarterLearningMap(activeBundle.graph);
    }
    return buildLearningMap(
      activeTopicTitle,
      messages.map((m) => ({
        role: m.role,
        text: m.text,
        ...(m.offTopic !== undefined ? { offTopic: m.offTopic } : {}),
      })),
    );
  }, [usingStarterPreview, hasAssistantMessages, activeBundle.graph, activeTopicTitle, messages]);

  const activeStarterFile = useMemo(
    () =>
      activeBundle.files.find((f) => f.path === selectedFilePath) ??
      activeBundle.files.find((f) => f.path.endsWith(".md")) ??
      activeBundle.files[0] ??
      null,
    [activeBundle.files, selectedFilePath],
  );

  const handleSelectMapNode = useCallback(
    (nodeId: string): void => {
      setSelectedNodeId(nodeId);
      const matchingPath = `nodes/${nodeId}.md`;
      if (activeBundle.files.some((f) => f.path === matchingPath)) {
        setSelectedFilePath(matchingPath);
      }
    },
    [activeBundle.files],
  );

  const { nodeCoords, canvasW, canvasH } = useMemo(
    () => computeMapLayout(learningMap, orientation),
    [learningMap, orientation],
  );

  function handleSwitchStarter(bundle: CartridgeBundle): void {
    onSelectBundle(bundle);
    setActiveThreadId(null);
    setUsingStarterPreview(true);
    setActiveTopicTitle(bundle.title);
    setSelectedNodeId(bundle.graph.nodes[0]?.id ?? "node-start");
    setSelectedFilePath(
      bundle.files.find((f) => f.path.endsWith(".md"))?.path ?? bundle.files[0]?.path ?? "",
    );
    setRenameError(null);
    setGitSnapshot(null);
    setGitFinalizeError(null);
    requestViewReset();
    setMessages([
      {
        id: `switch-${Date.now()}`,
        role: "system",
        text: signedIn
          ? `Switched to "${bundle.title}". Send a message below to advance step by step.`
          : `Switched to "${bundle.title}". Guest mode records notes locally; sign in for live AI replies and automatic checkpoints.`,
        createdAtMs: Date.now(),
      },
    ]);
  }

  async function handleNewThread(): Promise<void> {
    setActiveThreadId(null);
    setUsingStarterPreview(false);
    setActiveTopicTitle("New learning goal");
    setSelectedNodeId("node-start");
    setRenameError(null);
    setGitSnapshot(null);
    setGitFinalizeError(null);
    requestViewReset();
    requestComposerText("");
    setMessages([
      {
        id: `new-${Date.now()}`,
        role: "system",
        text: signedIn
          ? "Type what you want to learn below to start a new thread and build its map."
          : "Type what you want to learn below to record local notes, or sign in for live AI replies.",
        createdAtMs: Date.now(),
      },
    ]);
  }

  const refreshCredits = useCallback(async (): Promise<void> => {
    const credRes = await apiFetch("/api/me/credits", parseCreditsSummary);
    if (credRes.ok && credRes.envelope?.data) {
      setCredits(credRes.envelope.data);
    }
  }, []);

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
      try {
        let threadId = activeThreadId;
        if (threadId === null) {
          const created = await apiFetch("/api/threads", parseThreadSummary, {
            method: "POST",
            body: JSON.stringify({ mode: activeBundle.mode, starterId: activeBundle.id }),
          });
          if (!created.ok || !created.envelope?.data) {
            setWorkspaceError(created.envelope?.message ?? "Could not create thread.");
            return false;
          }
          const createdThread = created.envelope.data;
          threadId = createdThread.id;
          setActiveThreadId(threadId);
          setActiveTopicTitle(trimmed.slice(0, 48));
          setThreads((prev) => [createdThread, ...prev]);
        }

        optimisticId = `u-${now}`;
        const currentOptimisticId = optimisticId;
        setMessages((prev) => [
          ...prev,
          { id: currentOptimisticId, role: "user", text: trimmed, createdAtMs: now },
        ]);
        const chosenMeta = models.find((m) => m.id === selectedModel);
        const activeNode = learningMap.nodes.find((n) => n.id === selectedNodeId);
        const turnRes = await apiFetch(`/api/threads/${threadId}/turn`, parseTurnResponse, {
          method: "POST",
          body: JSON.stringify({
            message: trimmed,
            model: selectedModel,
            contextLength: chosenMeta?.contextLength ?? 128000,
            activeNodeContext: `${activeNode?.kind ?? "start"}: ${activeNode?.label ?? activeTopicTitle}`,
          }),
        });
        setLastRequestId(turnRes.envelope?.requestId ?? null);
        let succeeded = false;
        if (turnRes.ok && turnRes.envelope?.data) {
          const assistant = turnRes.envelope.data.assistantMessage;
          const decision = turnRes.envelope.data.decision ?? null;
          const classifiedOffTopic =
            decision !== null
              ? decision.route === "detour" || decision.offTopicProb >= 0.65
              : undefined;
          setMessages((prev) => [
            ...prev.map((m) =>
              m.id === currentOptimisticId && classifiedOffTopic !== undefined
                ? { ...m, offTopic: classifiedOffTopic }
                : m,
            ),
            {
              id: assistant.id,
              role: "assistant",
              text: assistant.contentText,
              createdAtMs: assistant.createdAt,
              ...(decision !== null ? { prismDecision: decision } : {}),
            },
          ]);
          const nextTitle = turnRes.envelope.data.title;
          setActiveTopicTitle(nextTitle);
          setThreads((prev) =>
            prev.map((t) => (t.id === threadId ? { ...t, title: nextTitle } : t)),
          );
          succeeded = true;
        } else {
          setMessages((prev) => rollbackFailedMessage(prev, currentOptimisticId));
          setWorkspaceError(turnRes.envelope?.message ?? "Turn failed. Please try again.");
        }
        await refreshCredits();
        return succeeded;
      } catch (err: unknown) {
        if (optimisticId !== null) {
          const failedId = optimisticId;
          setMessages((prev) => rollbackFailedMessage(prev, failedId));
        }
        setWorkspaceError(formatSubmitError(err, "Network error while sending message."));
        return false;
      } finally {
        setSending(false);
      }
    },
    [
      activeBundle.id,
      activeBundle.mode,
      activeThreadId,
      activeTopicTitle,
      learningMap.nodes,
      models,
      refreshCredits,
      selectedModel,
      selectedNodeId,
      sending,
      signedIn,
    ],
  );

  const handleSearchTranscript = useCallback(
    async (query: string): Promise<void> => {
      if (!signedIn || activeThreadId === null || query.trim().length === 0) {
        setSearchNote("Open a saved thread first.");
        return;
      }
      const res = await apiFetch(
        `/api/threads/${activeThreadId}/transcript/search?q=${encodeURIComponent(query.trim())}`,
        parseTranscriptSearchHits,
      );
      if (res.ok && res.envelope?.data) {
        setSearchNote(`${res.envelope.data.length} match(es)`);
      } else {
        setSearchNote("Search unavailable.");
      }
    },
    [signedIn, activeThreadId],
  );

  const handleRenameThread = useCallback(
    async (rawTitle: string): Promise<boolean> => {
      if (!signedIn || activeThreadId === null || renaming) {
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
          `/api/threads/${encodeURIComponent(activeThreadId)}`,
          parseThreadUpdatedResult,
          {
            method: "PATCH",
            body: JSON.stringify({ title: trimmed }),
          },
        );
        setLastRequestId(res.envelope?.requestId ?? null);
        if (res.ok && res.envelope?.data?.updated === true) {
          const nextTitle = res.envelope.data.title ?? trimmed;
          setActiveTopicTitle(nextTitle);
          setThreads((prev) =>
            prev.map((t) => (t.id === activeThreadId ? { ...t, title: nextTitle } : t)),
          );
          return true;
        }
        if (res.status === 404) {
          setThreads((prev) => prev.filter((t) => t.id !== activeThreadId));
          setActiveThreadId(null);
          setRenameError("Thread no longer exists.");
          return false;
        }
        setRenameError(res.envelope?.message ?? "Could not rename thread.");
        return false;
      } catch (err: unknown) {
        setRenameError(formatSubmitError(err, "Network error while renaming thread."));
        return false;
      } finally {
        setRenaming(false);
      }
    },
    [activeThreadId, renaming, signedIn],
  );

  const handleDeleteThread = useCallback(async (): Promise<boolean> => {
    if (!signedIn || activeThreadId === null || deletingThread) {
      return false;
    }
    const targetId = activeThreadId;
    setDeletingThread(true);
    setDeleteThreadError(null);
    try {
      const res = await apiFetch(
        `/api/threads/${encodeURIComponent(targetId)}`,
        parseThreadDeletedResult,
        { method: "DELETE" },
      );
      setLastRequestId(res.envelope?.requestId ?? null);
      if ((res.ok && res.envelope?.data?.deleted === true) || res.status === 404) {
        setThreads((prev) => {
          const next = prev.filter((t) => t.id !== targetId);
          onThreadsLoaded?.(next);
          return next;
        });
        setActiveThreadId(null);
        setUsingStarterPreview(false);
        setActiveTopicTitle("New learning goal");
        setSelectedNodeId("node-start");
        setRenameError(null);
        setGitSnapshot(null);
        setGitFinalizeError(null);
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
        return true;
      }
      setDeleteThreadError(res.envelope?.message ?? "Could not delete thread.");
      return false;
    } catch (err: unknown) {
      setDeleteThreadError(formatSubmitError(err, "Network error while deleting thread."));
      return false;
    } finally {
      setDeletingThread(false);
    }
  }, [activeThreadId, deletingThread, onThreadsLoaded, requestComposerText, requestViewReset, signedIn]);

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
        setImporting(false);
      }
    },
    [handleOpenThread, importing, onThreadsLoaded, signedIn],
  );

  const handlePrepareGitSnapshot = useCallback(async (): Promise<void> => {
    if (!signedIn || activeThreadId === null || preparingGitSnapshot) {
      return;
    }
    setPreparingGitSnapshot(true);
    setGitFinalizeError(null);
    setWorkspaceError(null);
    try {
      const files = buildThreadExportFiles({
        topicTitle: activeTopicTitle,
        mode: activeBundle.mode,
        messages,
        learningMap,
      });
      const res = await apiFetch(
        `/api/threads/${encodeURIComponent(activeThreadId)}/export-git/prepare`,
        parseGitExportPrepareResult,
        {
          method: "POST",
          body: JSON.stringify({ files }),
        },
      );
      setLastRequestId(res.envelope?.requestId ?? null);
      if (res.ok && res.envelope?.data) {
        const data = res.envelope.data;
        if (!data.changed) {
          setGitSnapshot({ kind: "unchanged", contentSha256: data.contentSha256 });
        } else {
          setGitSnapshot({
            kind: "prepared",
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
          responseCode: res.envelope?.responseCode ?? null,
          message: res.envelope?.message ?? "Could not prepare Git snapshot.",
        });
      }
    } catch (err: unknown) {
      setGitSnapshot({
        kind: "error",
        responseCode: null,
        message: formatSubmitError(err, "Network error while preparing Git snapshot."),
      });
    } finally {
      setPreparingGitSnapshot(false);
    }
  }, [activeBundle.mode, activeThreadId, activeTopicTitle, learningMap, messages, preparingGitSnapshot, signedIn]);

  const handleFinalizeGitHead = useCallback(
    async (headSha: string): Promise<boolean> => {
      if (
        !signedIn ||
        activeThreadId === null ||
        gitSnapshot === null ||
        gitSnapshot.kind !== "prepared" ||
        finalizingGitHead
      ) {
        return false;
      }
      setFinalizingGitHead(true);
      setGitFinalizeError(null);
      try {
        const res = await finalizeGitExportHead(activeThreadId, {
          repoName: gitSnapshot.repoName,
          headSha,
          contentSha256: gitSnapshot.contentSha256,
        });
        setLastRequestId(res.envelope?.requestId ?? null);
        if (res.ok && res.envelope?.data) {
          const confirmedSha = res.envelope.data.headSha;
          setGitSnapshot((prev) =>
            prev !== null && prev.kind === "prepared"
              ? { ...prev, finalizedHeadSha: confirmedSha }
              : prev,
          );
          return true;
        }
        setGitFinalizeError(res.envelope?.message ?? "Could not finalize commit SHA.");
        return false;
      } catch (err: unknown) {
        setGitFinalizeError(formatSubmitError(err, "Network error while finalizing commit SHA."));
        return false;
      } finally {
        setFinalizingGitHead(false);
      }
    },
    [activeThreadId, finalizingGitHead, gitSnapshot, signedIn],
  );

  function handleExportJson(): void {
    const payload = JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        topic: activeTopicTitle,
        orientation,
        learningMap,
        messages,
      },
      null,
      2,
    );
    const blob = new Blob([payload], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `prismoar-map.json`;
    link.click();
    URL.revokeObjectURL(url);
    setExportStatus("Saved prismoar-map.json");
  }

  return (
    <section className="ws-shell">
      <h1 className="sr-only">Workspace: {activeTopicTitle}</h1>
      <LiveAnnouncer message={exportStatus} tone="polite" visuallyHidden />
      <WorkspaceToolbar
        leftCollapsed={leftCollapsed}
        onToggleLeft={() => {
          setLeftCollapsed((prev) => {
            if (prev) {
              threadsFocus.markExpandedByUser();
            } else {
              threadsFocus.markCollapsedByUser();
            }
            return !prev;
          });
        }}
        orientation={orientation}
        onSelectOrientation={(next) => {
          setOrientation(next);
          requestViewReset();
        }}
        chatCollapsed={chatCollapsed}
        onToggleChat={() => {
          setChatCollapsed((prev) => {
            if (prev) {
              chatFocus.markExpandedByUser();
            } else {
              chatFocus.markCollapsedByUser();
            }
            return !prev;
          });
        }}
        signedIn={signedIn}
        activeThreadId={activeThreadId}
        models={models}
        selectedModel={selectedModel}
        onSelectModel={setSelectedModel}
        credits={credits}
        importing={importing}
        preparingGitSnapshot={preparingGitSnapshot}
        docIntelOpen={docIntelOpen}
        onToggleDocIntel={() => setDocIntelOpen((prev) => !prev)}
        onImportJsonFile={handleImportJsonFile}
        onPrepareGitSnapshot={handlePrepareGitSnapshot}
        onExportJson={handleExportJson}
        workspaceError={workspaceError}
        onDismissError={() => setWorkspaceError(null)}
        showThreadsButtonRef={showThreadsButtonRef}
        showChatButtonRef={showChatButtonRef}
        docIntelButtonRef={docIntelButtonRef}
        exportSummaryRef={exportSummaryRef}
      />

      {signedIn && docIntelOpen && (
        <DocIntelPanel
          provider={docIntelProvider}
          state={docIntel.state}
          onSubmitFile={docIntel.submitFile}
          onInsertIntoChat={(markdown, language) => {
            const snippet = markdown.trim().slice(0, 8_000);
            requestComposerText(
              `Help me study these extracted document notes (${language}):\n\n${snippet}`,
            );
            chatFocus.markProgrammaticChange();
            setChatCollapsed(false);
          }}
          onReset={docIntel.reset}
          onDismiss={() => {
            docIntelFocus.markCloseFromUser();
            setDocIntelOpen(false);
          }}
        />
      )}

      {gitSnapshot !== null && (
        <GitSnapshotPanel
          state={gitSnapshot}
          finalizing={finalizingGitHead}
          finalizeError={gitFinalizeError}
          onFinalizeHead={handleFinalizeGitHead}
          onDismiss={() => {
            gitSnapshotFocus.markCloseFromUser();
            setGitSnapshot(null);
            setGitFinalizeError(null);
          }}
        />
      )}

      <div className={`ws-workbench${leftCollapsed ? " no-left" : ""}`}>
        {!leftCollapsed && (
          <ThreadSidebar
            signedIn={signedIn}
            threads={threads}
            activeThreadId={activeThreadId}
            starters={starters}
            activeTopicTitle={activeTopicTitle}
            searchNote={searchNote}
            exportStatus={exportStatus}
            renaming={renaming}
            renameError={renameError}
            deleting={deletingThread}
            deleteError={deleteThreadError}
            onNewThread={handleNewThread}
            onOpenThread={handleOpenThread}
            onRenameThread={handleRenameThread}
            onDeleteThread={handleDeleteThread}
            onSwitchStarter={handleSwitchStarter}
            onSearchTranscript={handleSearchTranscript}
            onCollapse={() => {
              threadsFocus.markCollapsedByUser();
              setLeftCollapsed(true);
            }}
            hideButtonRef={hideThreadsButtonRef}
          />
        )}

        <div
          className={`ws-main-split ${orientation === "LR" ? "ws-layout-lr" : "ws-layout-td"}${chatCollapsed ? " chat-hidden" : ""}`}
        >
          <div className="ws-map-stack">
            <LearningMapCanvas
              orientation={orientation}
              activeTopicTitle={activeTopicTitle}
              learningMap={learningMap}
              nodeCoords={nodeCoords}
              canvasW={canvasW}
              canvasH={canvasH}
              selectedNodeId={selectedNodeId}
              onSelectNode={handleSelectMapNode}
              viewResetKey={viewResetKey}
            />
            {!signedIn && usingStarterPreview && (
              <StarterNotesPanel
                files={activeBundle.files}
                open={starterFilesOpen}
                selectedNodeId={selectedNodeId}
                activeStarterFile={activeStarterFile}
                onToggleOpen={() => setStarterFilesOpen((prev) => !prev)}
                onSelectFilePath={setSelectedFilePath}
              />
            )}
          </div>

          {!chatCollapsed && (
            <ChatPane
              lastRequestId={lastRequestId}
              activeTopicTitle={activeTopicTitle}
              activeThreadId={activeThreadId}
              signedIn={signedIn}
              onSignInClick={onSignInClick}
              messages={messages}
              sending={sending}
              prefillRequest={prefillRequest}
              onSubmitMessage={handleSubmitMessage}
              onCollapse={() => {
                chatFocus.markCollapsedByUser();
                setChatCollapsed(true);
              }}
              hideButtonRef={hideChatButtonRef}
            />
          )}
        </div>
      </div>
    </section>
  );
}
