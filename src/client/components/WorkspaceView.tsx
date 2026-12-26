import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactElement,
} from "react";
import type { CartridgeBundle } from "../../shared/cartridge-schema.js";
import { formatLocalDateTime } from "../../shared/format-time.js";
import {
  buildLearningMap,
  buildStarterLearningMap,
  type LearningNode,
} from "../../shared/learning-map.js";
import {
  parseArray,
  parseBoolean,
  parseFiniteNumber,
  parseRecord,
  parseString,
} from "../../shared/runtime-guards.js";
import { apiFetch, getSessionByokKey } from "../api.js";
import {
  clampZoom,
  formatSubmitError,
  isMapNodeTarget,
  resolveModelsRefreshFailure,
  resolveSelectedModel,
  rollbackFailedMessage,
  type WorkspaceMessage,
  type WorkspaceModelItem,
} from "../workspace-state.js";
import { FormField } from "./FormField.js";
import { SafeMarkdown } from "./SafeMarkdown.js";

interface WorkspaceViewProps {
  readonly starters: readonly CartridgeBundle[];
  readonly activeBundle: CartridgeBundle;
  readonly onSelectBundle: (bundle: CartridgeBundle) => void;
  readonly signedIn?: boolean;
  readonly initialThreadId?: string | null;
  readonly pendingTopic?: string | null;
  readonly onSignInClick?: () => void;
  readonly onClearLaunchState?: () => void;
}

type Orientation = "LR" | "TD";

interface ThreadSummary {
  readonly id: string;
  readonly title: string;
  readonly mode: string;
  readonly lastActivityAt: number;
}

const LAST_MODEL_STORAGE_KEY = "prismoar.lastModel";
const SHOW_PROVISIONED_STORAGE_KEY = "prismoar.showProvisionedModels";
const PAN_STEP_PX = 48;

interface CreditsSummary {
  readonly percentUsed: number;
  readonly byokSaved: boolean;
}

interface ThreadDetailData {
  readonly thread: { readonly id: string; readonly title: string };
  readonly messages: ReadonlyArray<{
    readonly id: string;
    readonly role: string;
    readonly contentText: string;
    readonly createdAt: number;
  }>;
}

interface TurnResponseData {
  readonly title: string;
  readonly assistantMessage: {
    readonly id: string;
    readonly contentText: string;
    readonly createdAt: number;
  };
}

interface TranscriptSearchHit {
  readonly messageId: string;
  readonly snippet: string;
}

function parseThreadSummary(value: unknown): ThreadSummary | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const title = parseString(rec["title"]);
  const mode = parseString(rec["mode"]);
  const lastActivityAt = parseFiniteNumber(rec["lastActivityAt"]);
  if (id === null || title === null || mode === null || lastActivityAt === null) return null;
  return { id, title, mode, lastActivityAt };
}

const parseThreadSummaries = parseArray(parseThreadSummary);

function parseModelItem(value: unknown): WorkspaceModelItem | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  if (id === null) return null;
  const rawDisplayName = rec["displayName"];
  const rawContextLength = rec["contextLength"];
  let displayName: string | undefined;
  if (rawDisplayName !== undefined) {
    const parsedName = parseString(rawDisplayName);
    if (parsedName === null) return null;
    displayName = parsedName;
  }
  let contextLength: number | undefined;
  if (rawContextLength !== undefined) {
    const parsedCtx = parseFiniteNumber(rawContextLength);
    if (parsedCtx === null) return null;
    contextLength = parsedCtx;
  }
  return { id, displayName, contextLength };
}

const parseModelItems = parseArray(parseModelItem);

function parseModelsResponse(value: unknown): { readonly models: readonly WorkspaceModelItem[] } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const models = parseModelItems(rec["models"]);
  if (models === null) return null;
  return { models };
}

function parseCreditsSummary(value: unknown): CreditsSummary | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const percentUsed = parseFiniteNumber(rec["percentUsed"]);
  const byokSaved = parseBoolean(rec["byokSaved"]);
  if (percentUsed === null || byokSaved === null) return null;
  return { percentUsed, byokSaved };
}

function parseThreadMessage(
  value: unknown,
): { readonly id: string; readonly role: string; readonly contentText: string; readonly createdAt: number } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const role = parseString(rec["role"]);
  const contentText = parseString(rec["contentText"]);
  const createdAt = parseFiniteNumber(rec["createdAt"]);
  if (id === null || role === null || contentText === null || createdAt === null) return null;
  return { id, role, contentText, createdAt };
}

const parseThreadMessages = parseArray(parseThreadMessage);

function parseThreadDetail(value: unknown): ThreadDetailData | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const threadRec = parseRecord(rec["thread"]);
  if (threadRec === null) return null;
  const id = parseString(threadRec["id"]);
  const title = parseString(threadRec["title"]);
  const messages = parseThreadMessages(rec["messages"]);
  if (id === null || title === null || messages === null) return null;
  return { thread: { id, title }, messages };
}

function parseTurnResponse(value: unknown): TurnResponseData | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const title = parseString(rec["title"]);
  const msgRec = parseRecord(rec["assistantMessage"]);
  if (title === null || msgRec === null) return null;
  const id = parseString(msgRec["id"]);
  const contentText = parseString(msgRec["contentText"]);
  const createdAt = parseFiniteNumber(msgRec["createdAt"]);
  if (id === null || contentText === null || createdAt === null) return null;
  return { title, assistantMessage: { id, contentText, createdAt } };
}

function parseTranscriptSearchHit(value: unknown): TranscriptSearchHit | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const messageId = parseString(rec["messageId"]);
  const snippet = parseString(rec["snippet"]);
  if (messageId === null || snippet === null) return null;
  return { messageId, snippet };
}

const parseTranscriptSearchHits = parseArray(parseTranscriptSearchHit);
function nodeStroke(kind: LearningNode["kind"], status: LearningNode["status"]): string {
  if (kind === "goal") return "var(--sage)";
  if (kind === "detour") return "var(--amber)";
  if (kind === "branch") return "var(--teal)";
  if (status === "active") return "var(--amber)";
  if (kind === "start" || status === "covered") return "var(--accent)";
  return "var(--border-strong)";
}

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
}: WorkspaceViewProps): ReactElement {
  const mapId = useId();
  const [orientation, setOrientation] = useState<Orientation>("LR");
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [chatCollapsed, setChatCollapsed] = useState(false);
  const [starterFilesOpen, setStarterFilesOpen] = useState(false);
  const [selectedFilePath, setSelectedFilePath] = useState<string>(
    () => activeBundle.files.find((f) => f.path.endsWith(".md"))?.path ?? activeBundle.files[0]?.path ?? "",
  );
  const [usingStarterPreview, setUsingStarterPreview] = useState<boolean>(
    () => pendingTopic === null && initialThreadId === null,
  );
  const [selectedNodeId, setSelectedNodeId] = useState<string>(
    () => activeBundle.graph.nodes[0]?.id ?? "node-start",
  );
  const [input, setInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchNote, setSearchNote] = useState<string | null>(null);
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [lastRequestId, setLastRequestId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [threads, setThreads] = useState<readonly ThreadSummary[]>([]);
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

  // Pan & zoom state for the interactive state-machine canvas
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<{ readonly x: number; readonly y: number }>({ x: 0, y: 0 });
  const panViewportRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  }>({ active: false, startX: 0, startY: 0, originX: 0, originY: 0 });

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
          apiFetch("/api/threads", parseThreadSummaries),
          apiFetch(modelsPath, parseModelsResponse),
          apiFetch("/api/me/credits", parseCreditsSummary),
        ]);
        if (cancelled) {
          return;
        }
        if (thrRes.ok && thrRes.envelope?.data) {
          setThreads(thrRes.envelope.data);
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
  }, [signedIn]);

  useEffect(() => {
    const viewport = panViewportRef.current;
    if (viewport === null) {
      return;
    }
    const onWheel = (e: globalThis.WheelEvent): void => {
      e.preventDefault();
      setZoom((prev) => clampZoom(prev, e.deltaY));
    };
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      viewport.removeEventListener("wheel", onWheel);
    };
  }, []);

  useEffect(() => {
    if (pendingTopic !== null && pendingTopic.trim().length > 0) {
      setInput(pendingTopic);
      setActiveThreadId(null);
      setUsingStarterPreview(false);
      setActiveTopicTitle(pendingTopic);
      setSelectedNodeId("node-start");
      setZoom(1);
      setPan({ x: 0, y: 0 });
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
  }, [pendingTopic, initialThreadId, signedIn]);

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

  function handleSelectMapNode(nodeId: string): void {
    setSelectedNodeId(nodeId);
    const matchingPath = `nodes/${nodeId}.md`;
    if (activeBundle.files.some((f) => f.path === matchingPath)) {
      setSelectedFilePath(matchingPath);
    }
  }

  // Compute clean LR or TD coordinates from (depth, lane) so parallel branches spread cleanly
  const { nodeCoords, canvasW, canvasH } = useMemo(() => {
    const coords = new Map<string, { readonly x: number; readonly y: number }>();
    let maxDepth = 0;
    let minLane = 0;
    let maxLane = 0;
    for (const node of learningMap.nodes) {
      if (node.depth > maxDepth) maxDepth = node.depth;
      if (node.lane < minLane) minLane = node.lane;
      if (node.lane > maxLane) maxLane = node.lane;
    }

    const hasEdgeLabels = learningMap.edges.some((e) => e.label !== undefined && e.label.length > 0);
    const depthStep = orientation === "LR" ? (hasEdgeLabels ? 265 : 190) : hasEdgeLabels ? 124 : 108;
    const laneStep = orientation === "LR" ? (hasEdgeLabels ? 104 : 86) : hasEdgeLabels ? 210 : 168;
    const laneSpan = Math.max(1, maxLane - minLane);

    for (const node of learningMap.nodes) {
      if (orientation === "LR") {
        coords.set(node.id, {
          x: 110 + node.depth * depthStep,
          y: 80 + (node.lane - minLane) * laneStep,
        });
      } else {
        coords.set(node.id, {
          x: 115 + (node.lane - minLane) * laneStep,
          y: 62 + node.depth * depthStep,
        });
      }
    }

    const w =
      orientation === "LR"
        ? Math.max(680, (maxDepth + 1) * depthStep + 60)
        : Math.max(460, laneSpan * laneStep + 230);
    const h =
      orientation === "LR"
        ? Math.max(260, laneSpan * laneStep + 160)
        : Math.max(380, (maxDepth + 1) * depthStep + 70);

    return { nodeCoords: coords, canvasW: w, canvasH: h };
  }, [learningMap, orientation]);

  function handlePointerDown(e: PointerEvent<HTMLDivElement>): void {
    if (isMapNodeTarget(e.target)) {
      return;
    }
    dragRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      originX: pan.x,
      originY: pan.y,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function handlePointerMove(e: PointerEvent<HTMLDivElement>): void {
    if (!dragRef.current.active) {
      return;
    }
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    setPan({ x: dragRef.current.originX + dx, y: dragRef.current.originY + dy });
  }

  function handlePointerUp(e: PointerEvent<HTMLDivElement>): void {
    dragRef.current.active = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore if capture was already released.
    }
  }

  function panBy(dx: number, dy: number): void {
    setPan((prev) => ({ x: prev.x + dx, y: prev.y + dy }));
  }

  function handleViewportKeyDown(e: KeyboardEvent<HTMLDivElement>): void {
    const target = e.target;
    if (
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement
    ) {
      return;
    }
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      panBy(PAN_STEP_PX, 0);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      panBy(-PAN_STEP_PX, 0);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      panBy(0, PAN_STEP_PX);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      panBy(0, -PAN_STEP_PX);
    }
  }

  function resetView(): void {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }

  function handleSwitchStarter(bundle: CartridgeBundle): void {
    onSelectBundle(bundle);
    setActiveThreadId(null);
    setUsingStarterPreview(true);
    setActiveTopicTitle(bundle.title);
    setSelectedNodeId(bundle.graph.nodes[0]?.id ?? "node-start");
    setSelectedFilePath(
      bundle.files.find((f) => f.path.endsWith(".md"))?.path ?? bundle.files[0]?.path ?? "",
    );
    resetView();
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

  async function handleOpenThread(threadId: string): Promise<void> {
    const res = await apiFetch(`/api/threads/${threadId}`, parseThreadDetail);
    if (res.ok && res.envelope?.data) {
      setActiveThreadId(threadId);
      setUsingStarterPreview(false);
      setActiveTopicTitle(res.envelope.data.thread.title);
      setLastRequestId(res.envelope.requestId);
      setExportStatus(null);
      resetView();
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
  }

  async function handleNewThread(): Promise<void> {
    setActiveThreadId(null);
    setUsingStarterPreview(false);
    setActiveTopicTitle("New learning goal");
    setSelectedNodeId("node-start");
    resetView();
    setInput("");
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

  async function refreshCredits(): Promise<void> {
    const credRes = await apiFetch("/api/me/credits", parseCreditsSummary);
    if (credRes.ok && credRes.envelope?.data) {
      setCredits(credRes.envelope.data);
    }
  }

  async function handleSubmit(e: FormEvent): Promise<void> {
    e.preventDefault();
    const trimmed = input.trim();
    if (trimmed.length === 0 || sending) {
      return;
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
      setInput("");
      return;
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
        const createdThread = created.envelope?.data ?? null;
        if (!created.ok || createdThread === null) {
          setWorkspaceError(created.envelope?.message ?? "Could not create thread.");
          return;
        }
        threadId = createdThread.id;
        setActiveThreadId(threadId);
        setActiveTopicTitle(trimmed.slice(0, 48));
        setThreads((prev) => [createdThread, ...prev]);
      }

      optimisticId = `u-${now}`;
      const currentOptimisticId = optimisticId;
      setMessages((prev) => [...prev, { id: currentOptimisticId, role: "user", text: trimmed, createdAtMs: now }]);
      setInput("");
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
        setMessages((prev) => rollbackFailedMessage(prev, currentOptimisticId));
        setInput(trimmed);
        setWorkspaceError(turnRes.envelope?.message ?? "Turn failed. Please try again.");
      }
      await refreshCredits();
    } catch (err: unknown) {
      if (optimisticId !== null) {
        const failedId = optimisticId;
        setMessages((prev) => rollbackFailedMessage(prev, failedId));
        setInput(trimmed);
      }
      setWorkspaceError(formatSubmitError(err, "Network error while sending message."));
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
    const res = await apiFetch(
      `/api/threads/${activeThreadId}/transcript/search?q=${encodeURIComponent(searchQuery.trim())}`,
      parseTranscriptSearchHits,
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
    link.download = `prismoar-map.json`;
    link.click();
    URL.revokeObjectURL(url);
    setExportStatus("Saved prismoar-map.json");
  }

  return (
    <section className="ws-shell">
      <h1 className="sr-only">Workspace: {activeTopicTitle}</h1>
      <div className="ws-toolbar">
        <div className="ws-toolbar-right">
          <button
            type="button"
            className="btn btn-sm"
            aria-expanded={!leftCollapsed}
            onClick={() => setLeftCollapsed((prev) => !prev)}
          >
            {leftCollapsed ? "Show Threads" : "Hide Threads"}
          </button>
          <div className="ws-seg" role="group" aria-label="Graph direction">
            <button
              type="button"
              className={`ws-seg-btn${orientation === "LR" ? " active" : ""}`}
              aria-pressed={orientation === "LR"}
              onClick={() => {
                setOrientation("LR");
                resetView();
              }}
            >
              LR (Top Map)
            </button>
            <button
              type="button"
              className={`ws-seg-btn${orientation === "TD" ? " active" : ""}`}
              aria-pressed={orientation === "TD"}
              onClick={() => {
                setOrientation("TD");
                resetView();
              }}
            >
              TD (Left Map)
            </button>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            aria-expanded={!chatCollapsed}
            onClick={() => setChatCollapsed((prev) => !prev)}
          >
            {chatCollapsed ? "Show Chat" : "Hide Chat"}
          </button>
        </div>

        <div className="ws-toolbar-right">
          {signedIn && models.length > 0 && (
            <select
              className="text-input ws-model-select"
              value={selectedModel}
              onChange={(e) => {
                const nextId = e.target.value;
                setSelectedModel(nextId);
                try {
                  window.localStorage.setItem(LAST_MODEL_STORAGE_KEY, nextId);
                } catch {
                  // Ignore storage errors.
                }
              }}
              aria-label="Chat model"
            >
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName ?? m.id}
                </option>
              ))}
            </select>
          )}
          {signedIn && credits !== null && (
            <span className="tile-tag">
              {credits.byokSaved || getSessionByokKey().length > 0
                ? "BYOK active"
                : `credits: ${credits.percentUsed}% used`}
            </span>
          )}
          <button type="button" className="btn btn-sm btn-primary" onClick={handleExportJson}>
            Export
          </button>
        </div>
      </div>

      {workspaceError !== null && (
        <div className="ws-error-banner" role="alert">
          <span>{workspaceError}</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setWorkspaceError(null)}
            aria-label="Dismiss error"
          >
            Dismiss
          </button>
        </div>
      )}

      <div className={`ws-workbench${leftCollapsed ? " no-left" : ""}`}>
        {!leftCollapsed && (
          <aside className="ws-col ws-sidebar">
            <div className="panel">
              <div className="panel-body">
                <div className="starter-meta">THREADS</div>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => void handleNewThread()}
                >
                  + New Path
                </button>
                <div className="ws-list">
                  {signedIn && threads.length > 0
                    ? threads.slice(0, 8).map((t) => (
                        <button
                          key={t.id}
                          type="button"
                          className={`ws-thread-item${activeThreadId === t.id ? " active" : ""}`}
                          aria-current={activeThreadId === t.id ? "true" : undefined}
                          onClick={() => void handleOpenThread(t.id)}
                        >
                          <strong>{t.title}</strong>
                          <span className="starter-meta">
                            {formatLocalDateTime(t.lastActivityAt)}
                          </span>
                        </button>
                      ))
                    : starters.map((s) => (
                        <button
                          key={s.id}
                          type="button"
                          className={`ws-thread-item${activeTopicTitle === s.title ? " active" : ""}`}
                          aria-current={activeTopicTitle === s.title ? "true" : undefined}
                          onClick={() => handleSwitchStarter(s)}
                        >
                          <strong>{s.title}</strong>
                          <span className="starter-meta">{s.mode}</span>
                        </button>
                      ))}
                </div>
              </div>
            </div>

            <div className="panel">
              <div className="panel-body">
                <div className="starter-meta">SEARCH (FTS5)</div>
                <form className="compose-row" onSubmit={(e) => void handleSearchTranscript(e)}>
                  <input
                    type="text"
                    className="text-input"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search..."
                    aria-label="Search transcript"
                  />
                  <button type="submit" className="btn btn-sm">
                    Go
                  </button>
                </form>
                <span className="starter-meta" role="status" aria-live="polite">
                  {searchNote ?? ""}
                </span>
                <span
                  className={exportStatus !== null ? "tile-tag" : "sr-only"}
                  role="status"
                  aria-live="polite"
                >
                  {exportStatus ?? ""}
                </span>
              </div>
            </div>
          </aside>
        )}

        <div
          className={`ws-main-split ${orientation === "LR" ? "ws-layout-lr" : "ws-layout-td"}${chatCollapsed ? " chat-hidden" : ""}`}
        >
          {/* INTERACTIVE PAN/ZOOM STATE-MACHINE MAP */}
          <div className="panel ws-map-panel">
            <div className="panel-head">
              <strong>
                LEARNING MAP ({orientation}) · {activeTopicTitle}
              </strong>
              <div className="ws-toolbar-right">
                <button
                  type="button"
                  className="btn btn-sm"
                  aria-label="Pan left"
                  onClick={() => panBy(PAN_STEP_PX, 0)}
                >
                  Left
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  aria-label="Pan up"
                  onClick={() => panBy(0, PAN_STEP_PX)}
                >
                  Up
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  aria-label="Pan down"
                  onClick={() => panBy(0, -PAN_STEP_PX)}
                >
                  Down
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  aria-label="Pan right"
                  onClick={() => panBy(-PAN_STEP_PX, 0)}
                >
                  Right
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  aria-label="Zoom out"
                  onClick={() => setZoom((z) => Math.max(0.45, Number((z - 0.15).toFixed(2))))}
                >
                  -
                </button>
                <span className="starter-meta">{Math.round(zoom * 100)}%</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  aria-label="Zoom in"
                  onClick={() => setZoom((z) => Math.min(2.5, Number((z + 0.15).toFixed(2))))}
                >
                  +
                </button>
                <button type="button" className="btn btn-sm" onClick={resetView}>
                  Reset
                </button>
              </div>
            </div>

            <div
              ref={panViewportRef}
              className="ws-pan-viewport"
              tabIndex={0}
              role="region"
              aria-label="Learning map viewport"
              onKeyDown={handleViewportKeyDown}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
            >
              <svg
                className="ws-pan-svg"
                viewBox={`0 0 ${canvasW} ${canvasH}`}
                role="group"
                aria-label="Interactive state-machine learning map"
              >
                <defs>
                  <marker
                    id="map-arrow"
                    markerWidth="8"
                    markerHeight="8"
                    refX="7"
                    refY="4"
                    orient="auto"
                  >
                    <path d="M 0 0 L 8 4 L 0 8 z" fill="var(--text-dim)" />
                  </marker>
                </defs>

                <g
                  transform={`translate(${pan.x + canvasW / 2} ${pan.y + canvasH / 2}) scale(${zoom}) translate(${-canvasW / 2} ${-canvasH / 2})`}
                >

                {learningMap.edges.map((edge) => {
                  const from = nodeCoords.get(edge.src);
                  const to = nodeCoords.get(edge.dst);
                  if (from === undefined || to === undefined) {
                    return null;
                  }
                  const isDotted = edge.style === "dotted";
                  const x1 = orientation === "LR" ? from.x + 68 : from.x;
                  const y1 = orientation === "LR" ? from.y : from.y + 24;
                  const x2 = orientation === "LR" ? to.x - 68 : to.x;
                  const y2 = orientation === "LR" ? to.y : to.y - 24;
                  const d =
                    orientation === "LR"
                      ? `M ${x1} ${y1} C ${(x1 + x2) / 2} ${y1}, ${(x1 + x2) / 2} ${y2}, ${x2} ${y2}`
                      : `M ${x1} ${y1} C ${x1} ${(y1 + y2) / 2}, ${x2} ${(y1 + y2) / 2}, ${x2} ${y2}`;

                  return (
                    <g key={edge.id}>
                      <path
                        d={d}
                        fill="none"
                        stroke={isDotted ? "var(--amber)" : "var(--accent)"}
                        strokeWidth={isDotted ? 1.7 : 2.1}
                        strokeDasharray={isDotted ? "5 5" : undefined}
                        markerEnd="url(#map-arrow)"
                      />
                      {edge.label && (
                        <text
                          x={(from.x + to.x) / 2}
                          y={(from.y + to.y) / 2 - 6}
                          textAnchor="middle"
                          fill="var(--text-dim)"
                          fontSize="9"
                          fontFamily="monospace"
                        >
                          {edge.label}
                        </text>
                      )}
                    </g>
                  );
                })}

                {learningMap.nodes.map((node) => {
                  const pos = nodeCoords.get(node.id);
                  if (pos === undefined) {
                    return null;
                  }
                  const selected = node.id === selectedNodeId;
                  const labelId = `${mapId}-${node.id}-label`;
                  const kindId = `${mapId}-${node.id}-kind`;
                  const truncated = node.label.length > 20;
                  return (
                    <g
                      key={node.id}
                      data-map-node="true"
                      role="button"
                      tabIndex={0}
                      aria-pressed={selected}
                      aria-labelledby={`${labelId} ${kindId}`}
                      onClick={() => handleSelectMapNode(node.id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          handleSelectMapNode(node.id);
                        }
                      }}
                      className="ws-map-node"
                    >
                      {truncated && <title>{node.label}</title>}
                      <rect
                        x={pos.x - 68}
                        y={pos.y - 24}
                        width={136}
                        height={48}
                        rx={node.kind === "start" || node.kind === "goal" ? 24 : 8}
                        fill={
                          node.kind === "goal"
                            ? "var(--add-soft)"
                            : node.kind === "detour"
                              ? "var(--change-soft)"
                              : selected
                                ? "var(--accent-soft)"
                                : "var(--bg-inset)"
                        }
                        stroke={nodeStroke(node.kind, node.status)}
                        strokeWidth={selected ? 2.4 : 1.5}
                      />
                      <text
                        id={labelId}
                        x={pos.x}
                        y={pos.y - 2}
                        textAnchor="middle"
                        fill="var(--text)"
                        fontSize="10.5"
                        fontWeight="600"
                      >
                        {truncated ? `${node.label.slice(0, 18)}...` : node.label}
                      </text>
                      <text
                        id={kindId}
                        x={pos.x}
                        y={pos.y + 13}
                        textAnchor="middle"
                        fill="var(--text-muted)"
                        fontSize="8.5"
                        fontFamily="monospace"
                      >
                        {node.kind}
                      </text>
                    </g>
                  );
                })}
                </g>
              </svg>
            </div>
            <div className="ws-map-footer">
              <span>
                Scroll to zoom · Drag, arrow keys, or buttons to pan · Solid = main path · Dotted = detour / next
              </span>
              {activeBundle.files.length > 0 && (
                <button
                  type="button"
                  className="btn btn-sm ws-notes-toggle"
                  aria-expanded={starterFilesOpen}
                  onClick={() => setStarterFilesOpen((prev) => !prev)}
                >
                  {starterFilesOpen
                    ? `Hide Starter Notes (${activeBundle.files.length})`
                    : `Starter Notes & Files (${activeBundle.files.length})`}
                </button>
              )}
            </div>

            {starterFilesOpen && activeBundle.files.length > 0 && (
              <div className="ws-starter-notes" aria-label="Starter notes and files">
                <div className="ws-file-tabs" role="tablist" aria-label="Starter bundle files">
                  {activeBundle.files.map((file) => {
                    const isSelected = activeStarterFile?.path === file.path;
                    const matchesSelectedNode = file.path === `nodes/${selectedNodeId}.md`;
                    return (
                      <button
                        key={file.path}
                        type="button"
                        role="tab"
                        aria-selected={isSelected}
                        className={`ws-file-tab${isSelected ? " active" : ""}${matchesSelectedNode ? " node-linked" : ""}`}
                        onClick={() => setSelectedFilePath(file.path)}
                      >
                        {file.path}
                      </button>
                    );
                  })}
                </div>
                {activeStarterFile !== null && (
                  <div className="ws-file-viewer" role="tabpanel">
                    {activeStarterFile.path.endsWith(".md") ? (
                      <SafeMarkdown text={activeStarterFile.content} />
                    ) : (
                      <pre className="ws-file-code">
                        <code>{activeStarterFile.content}</code>
                      </pre>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* COLLAPSIBLE CONVERSATION PANEL */}
          {!chatCollapsed && (
            <div className="panel ws-chat-panel">
              <div className="panel-head">
                <strong>CONVERSATION</strong>
                <span className="starter-meta">
                  {lastRequestId !== null ? `req: ${lastRequestId.slice(0, 8)}` : activeTopicTitle}
                </span>
              </div>
              <div className="panel-body ws-chat-body">
                {!signedIn && (
                  <div className="ws-guest-banner" role="status">
                    <span>Guest mode records messages locally. Sign in for live AI replies.</span>
                    {onSignInClick !== undefined && (
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        onClick={onSignInClick}
                      >
                        Sign in
                      </button>
                    )}
                  </div>
                )}
                <div className="msg-list ws-msg-scroll">
                  {messages.map((msg) => (
                    <div key={msg.id} className={`msg-item ${msg.role}`}>
                      <div className="msg-meta">
                        <span>{msg.role === "user" ? "you" : "prismoar"}</span>
                        <span>{formatLocalDateTime(msg.createdAtMs)}</span>
                      </div>
                      {msg.role === "assistant" ? (
                        <SafeMarkdown text={msg.text} />
                      ) : (
                        <div>{msg.text}</div>
                      )}
                    </div>
                  ))}
                </div>

                <form className="compose-row" onSubmit={(e) => void handleSubmit(e)}>
                  <FormField label="Conversation message" visuallyHidden>
                    {({ id }) => (
                      <input
                        id={id}
                        type="text"
                        className="text-input"
                        value={input}
                        onChange={(e) => setInput(e.target.value)}
                        placeholder="Ask a question or explore a checkpoint..."
                      />
                    )}
                  </FormField>
                  <button type="submit" className="btn btn-primary" disabled={sending}>
                    {sending ? "..." : "Send"}
                  </button>
                </form>
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
