import {
  useEffect,
  useMemo,
  useState,
  type FormEvent,
  type ReactElement,
} from "react";
import type { CartridgeBundle } from "../../shared/cartridge-schema.js";
import { buildLearningMap } from "../../shared/learning-map.js";
import { apiFetch } from "../api.js";
import { ChatPane } from "./workspace/ChatPane.js";
import { LearningMapCanvas } from "./workspace/LearningMapCanvas.js";
import { ThreadSidebar } from "./workspace/ThreadSidebar.js";
import {
  LAST_MODEL_STORAGE_KEY,
  SHOW_PROVISIONED_STORAGE_KEY,
  type CreditsSummary,
  type LocalMessage,
  type ModelItem,
  type Orientation,
  type ThreadSummary,
  type WorkspaceViewProps,
} from "./workspace/types.js";
import { WorkspaceToolbar } from "./workspace/WorkspaceToolbar.js";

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
  onClearLaunchState,
}: WorkspaceViewProps): ReactElement {
  const [orientation, setOrientation] = useState<Orientation>("LR");
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [chatCollapsed, setChatCollapsed] = useState(false);
  const [selectedNodeId, setSelectedNodeId] = useState<string>("node-start");
  const [input, setInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchNote, setSearchNote] = useState<string | null>(null);
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [lastRequestId, setLastRequestId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [threads, setThreads] = useState<readonly ThreadSummary[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [activeTopicTitle, setActiveTopicTitle] = useState<string>(activeBundle.title);
  const [models, setModels] = useState<readonly ModelItem[]>([]);
  const [selectedModel, setSelectedModel] = useState<string>(() => {
    try {
      return window.localStorage.getItem(LAST_MODEL_STORAGE_KEY) ?? "sarvam-105b";
    } catch {
      return "sarvam-105b";
    }
  });
  const [credits, setCredits] = useState<CreditsSummary | null>(null);
  const [messages, setMessages] = useState<readonly LocalMessage[]>([
    {
      id: "init-1",
      role: "system",
      text: `Ready to explore "${activeBundle.title}". Send a message below to build checkpoints from your start point toward your goal.`,
      createdAtMs: Date.now(),
    },
  ]);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<{ readonly x: number; readonly y: number }>({ x: 0, y: 0 });

  function resetView(): void {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }

  useEffect(() => {
    if (!signedIn) {
      return;
    }
    async function loadLiveWorkspace(): Promise<void> {
      let includeProvisioned = false;
      try {
        includeProvisioned = window.localStorage.getItem(SHOW_PROVISIONED_STORAGE_KEY) === "true";
      } catch {
        includeProvisioned = false;
      }
      const modelsPath = includeProvisioned ? "/api/models?includeProvisioned=true" : "/api/models";
      const [thrRes, modRes, credRes] = await Promise.all([
        apiFetch<readonly ThreadSummary[]>("/api/threads"),
        apiFetch<{ models: readonly ModelItem[] }>(modelsPath),
        apiFetch<CreditsSummary>("/api/me/credits"),
      ]);
      if (thrRes.ok && thrRes.envelope?.data) {
        setThreads(thrRes.envelope.data);
      }
      if (modRes.ok && modRes.envelope?.data?.models) {
        const list = modRes.envelope.data.models;
        setModels(list);
        setSelectedModel((prev) => {
          if (list.some((m) => m.id === prev)) {
            return prev;
          }
          const fallback = list[0]?.id ?? prev;
          try {
            window.localStorage.setItem(LAST_MODEL_STORAGE_KEY, fallback);
          } catch {
            // Ignore storage errors.
          }
          return fallback;
        });
      }
      if (credRes.ok && credRes.envelope?.data) {
        setCredits(credRes.envelope.data);
      }
    }
    void loadLiveWorkspace();
  }, [signedIn]);

  useEffect(() => {
    if (pendingTopic !== null && pendingTopic.trim().length > 0) {
      setInput(pendingTopic);
      setActiveThreadId(null);
      setActiveTopicTitle(pendingTopic);
      resetView();
      setMessages([
        {
          id: `topic-${Date.now()}`,
          role: "system",
          text: `Ready to start "${pendingTopic}". Press Send to begin building your checkpoints.`,
          createdAtMs: Date.now(),
        },
      ]);
      onClearLaunchState?.();
    } else if (signedIn && initialThreadId !== null) {
      void handleOpenThread(initialThreadId);
      onClearLaunchState?.();
    }
  }, [pendingTopic, initialThreadId, signedIn]);

  const learningMap = useMemo(
    () =>
      buildLearningMap(
        activeTopicTitle,
        messages.map((m) => ({ role: m.role, text: m.text })),
      ),
    [activeTopicTitle, messages],
  );

  function handleSwitchStarter(bundle: CartridgeBundle): void {
    onSelectBundle(bundle);
    setActiveThreadId(null);
    setActiveTopicTitle(bundle.title);
    resetView();
    setMessages([
      {
        id: `switch-${Date.now()}`,
        role: "system",
        text: `Switched to "${bundle.title}". Send a message below to advance step by step.`,
        createdAtMs: Date.now(),
      },
    ]);
  }

  async function handleOpenThread(threadId: string): Promise<void> {
    const res = await apiFetch<{
      thread: { id: string; title: string };
      messages: ReadonlyArray<{ id: string; role: string; contentText: string; createdAt: number }>;
    }>(`/api/threads/${threadId}`);
    if (res.ok && res.envelope?.data) {
      setActiveThreadId(threadId);
      setActiveTopicTitle(res.envelope.data.thread.title);
      setLastRequestId(res.envelope.requestId);
      resetView();
      setMessages(
        res.envelope.data.messages.map((m) => ({
          id: m.id,
          role: m.role === "user" ? "user" : m.role === "assistant" ? "assistant" : "system",
          text: m.contentText,
          createdAtMs: m.createdAt,
        })),
      );
    }
  }

  function handleNewThread(): void {
    setActiveThreadId(null);
    setActiveTopicTitle("New learning goal");
    resetView();
    setInput("");
    setMessages([
      {
        id: `new-${Date.now()}`,
        role: "system",
        text: "Type what you want to learn below to start a new thread and build its map.",
        createdAtMs: Date.now(),
      },
    ]);
  }

  async function handleSubmit(e: FormEvent): Promise<void> {
    e.preventDefault();
    const trimmed = input.trim();
    if (trimmed.length === 0 || sending) {
      return;
    }
    const now = Date.now();
    if (!signedIn) {
      if (activeTopicTitle === "New learning goal") setActiveTopicTitle(trimmed.slice(0, 48));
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
      setInput("");
      return;
    }

    setSending(true);
    try {
      let threadId = activeThreadId;
      if (threadId === null) {
        const created = await apiFetch<ThreadSummary>("/api/threads", {
          method: "POST",
          body: JSON.stringify({ mode: activeBundle.mode, starterId: activeBundle.id }),
        });
        if (!created.ok || !created.envelope?.data) {
          setExportStatus(created.envelope?.message ?? "Could not create thread.");
          return;
        }
        threadId = created.envelope.data.id;
        setActiveThreadId(threadId);
        setActiveTopicTitle(trimmed.slice(0, 48));
        setThreads((prev) => [created.envelope!.data!, ...prev]);
      }

      setMessages((prev) => [...prev, { id: `u-${now}`, role: "user", text: trimmed, createdAtMs: now }]);
      setInput("");
      const chosenMeta = models.find((m) => m.id === selectedModel);
      const activeNode = learningMap.nodes.find((n) => n.id === selectedNodeId);
      const turnRes = await apiFetch<{
        title: string;
        assistantMessage: { id: string; contentText: string; createdAt: number };
      }>(`/api/threads/${threadId}/turn`, {
        method: "POST",
        body: JSON.stringify({
          message: trimmed,
          model: selectedModel,
          contextLength: chosenMeta?.contextLength ?? 128000,
          activeNodeContext: `${activeNode?.kind ?? "start"}: ${activeNode?.label ?? activeTopicTitle}`,
        }),
      });
      setLastRequestId(turnRes.envelope?.requestId ?? null);
      if (turnRes.ok && turnRes.envelope?.data) {
        const assistant = turnRes.envelope.data.assistantMessage;
        setMessages((prev) => [
          ...prev,
          { id: assistant.id, role: "assistant", text: assistant.contentText, createdAtMs: assistant.createdAt },
        ]);
        const nextTitle = turnRes.envelope.data.title;
        setActiveTopicTitle(nextTitle);
        setThreads((prev) =>
          prev.map((t) => (t.id === threadId ? { ...t, title: nextTitle } : t)),
        );
      } else {
        setExportStatus(turnRes.envelope?.message ?? "Turn failed.");
      }
    } finally {
      setSending(false);
    }
  }

  async function handleSearchTranscript(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (!signedIn || activeThreadId === null || searchQuery.trim().length === 0) {
      setSearchNote("Open a saved thread first.");
      return;
    }
    const res = await apiFetch<ReadonlyArray<{ messageId: string; snippet: string }>>(
      `/api/threads/${activeThreadId}/transcript/search?q=${encodeURIComponent(searchQuery.trim())}`,
    );
    if (res.ok && res.envelope?.data) {
      setSearchNote(`${res.envelope.data.length} match(es)`);
    } else {
      setSearchNote("Search unavailable.");
    }
  }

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
    link.download = "prismoar-map.json";
    link.click();
    URL.revokeObjectURL(url);
    setExportStatus("Saved prismoar-map.json");
  }

  function handleSelectModel(nextId: string): void {
    setSelectedModel(nextId);
    try {
      window.localStorage.setItem(LAST_MODEL_STORAGE_KEY, nextId);
    } catch {
      // Ignore storage errors.
    }
  }

  return (
    <section className="ws-shell">
      <WorkspaceToolbar
        leftCollapsed={leftCollapsed}
        chatCollapsed={chatCollapsed}
        orientation={orientation}
        signedIn={signedIn}
        models={models}
        selectedModel={selectedModel}
        credits={credits}
        onToggleLeft={() => setLeftCollapsed((prev) => !prev)}
        onToggleChat={() => setChatCollapsed((prev) => !prev)}
        onSelectOrientation={(next) => {
          setOrientation(next);
          resetView();
        }}
        onSelectModel={handleSelectModel}
        onExportJson={handleExportJson}
      />

      <div className={`ws-workbench${leftCollapsed ? " no-left" : ""}`}>
        {!leftCollapsed && (
          <ThreadSidebar
            signedIn={signedIn}
            threads={threads}
            starters={starters}
            activeThreadId={activeThreadId}
            activeTopicTitle={activeTopicTitle}
            searchQuery={searchQuery}
            searchNote={searchNote}
            exportStatus={exportStatus}
            onNewThread={handleNewThread}
            onOpenThread={(id) => void handleOpenThread(id)}
            onSwitchStarter={handleSwitchStarter}
            onChangeSearchQuery={setSearchQuery}
            onSearchTranscript={(e) => void handleSearchTranscript(e)}
          />
        )}

        <div
          className={`ws-main-split ${orientation === "LR" ? "ws-layout-lr" : "ws-layout-td"}${chatCollapsed ? " chat-hidden" : ""}`}
        >
          <LearningMapCanvas
            learningMap={learningMap}
            orientation={orientation}
            activeTopicTitle={activeTopicTitle}
            selectedNodeId={selectedNodeId}
            zoom={zoom}
            pan={pan}
            onSelectNode={setSelectedNodeId}
            onChangeZoom={setZoom}
            onChangePan={setPan}
            onResetView={resetView}
          />

          {!chatCollapsed && (
            <ChatPane
              activeTopicTitle={activeTopicTitle}
              lastRequestId={lastRequestId}
              messages={messages}
              input={input}
              sending={sending}
              onChangeInput={setInput}
              onSubmit={(e) => void handleSubmit(e)}
            />
          )}
        </div>
      </div>
    </section>
  );
}
