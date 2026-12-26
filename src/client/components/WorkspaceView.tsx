import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import type { CartridgeBundle } from "../../shared/cartridge-schema.js";
import { buildLearningMap, buildStarterLearningMap } from "../../shared/learning-map.js";
import { apiFetch } from "../api.js";
import {
  formatSubmitError,
  resolveModelsRefreshFailure,
  resolveSelectedModel,
  rollbackFailedMessage,
  type WorkspaceMessage,
  type WorkspaceModelItem,
} from "../workspace-state.js";
import { ChatPane } from "./workspace/ChatPane.js";
import { LearningMapCanvas } from "./workspace/LearningMapCanvas.js";
import {
  computeMapLayout,
  LAST_MODEL_STORAGE_KEY,
  parseCreditsSummary,
  parseModelsResponse,
  parseThreadDetail,
  parseThreadSummaries,
  parseThreadSummary,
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
import { WorkspaceToolbar } from "./workspace/WorkspaceToolbar.js";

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
  const [leftCollapsed, setLeftCollapsed] = useState(false);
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
        const [thrRes, modRes, credRes] = await Promise.all([
          threadsLoaded ? Promise.resolve(null) : apiFetch("/api/threads", parseThreadSummaries),
          apiFetch(modelsPath, parseModelsResponse),
          apiFetch("/api/me/credits", parseCreditsSummary),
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
      const res = await apiFetch(`/api/threads/${threadId}`, parseThreadDetail);
      if (res.ok && res.envelope?.data) {
        setActiveThreadId(threadId);
        setUsingStarterPreview(false);
        setActiveTopicTitle(res.envelope.data.thread.title);
        setLastRequestId(res.envelope.requestId);
        setExportStatus(null);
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
      messages.map((m) => ({ role: m.role, text: m.text })),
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
          setMessages((prev) => [
            ...prev,
            {
              id: assistant.id,
              role: "assistant",
              text: assistant.contentText,
              createdAtMs: assistant.createdAt,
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
      <WorkspaceToolbar
        leftCollapsed={leftCollapsed}
        onToggleLeft={() => setLeftCollapsed((prev) => !prev)}
        orientation={orientation}
        onSelectOrientation={(next) => {
          setOrientation(next);
          requestViewReset();
        }}
        chatCollapsed={chatCollapsed}
        onToggleChat={() => setChatCollapsed((prev) => !prev)}
        signedIn={signedIn}
        models={models}
        selectedModel={selectedModel}
        onSelectModel={setSelectedModel}
        credits={credits}
        onExportJson={handleExportJson}
        workspaceError={workspaceError}
        onDismissError={() => setWorkspaceError(null)}
      />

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
            onNewThread={handleNewThread}
            onOpenThread={handleOpenThread}
            onSwitchStarter={handleSwitchStarter}
            onSearchTranscript={handleSearchTranscript}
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
            <StarterNotesPanel
              files={activeBundle.files}
              open={starterFilesOpen}
              selectedNodeId={selectedNodeId}
              activeStarterFile={activeStarterFile}
              onToggleOpen={() => setStarterFilesOpen((prev) => !prev)}
              onSelectFilePath={setSelectedFilePath}
            />
          </div>

          {!chatCollapsed && (
            <ChatPane
              lastRequestId={lastRequestId}
              activeTopicTitle={activeTopicTitle}
              signedIn={signedIn}
              onSignInClick={onSignInClick}
              messages={messages}
              sending={sending}
              prefillRequest={prefillRequest}
              onSubmitMessage={handleSubmitMessage}
            />
          )}
        </div>
      </div>
    </section>
  );
}
