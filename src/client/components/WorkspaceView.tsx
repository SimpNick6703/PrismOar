import { useEffect, useState, type FormEvent, type ReactElement } from "react";
import type { CartridgeBundle, GraphNode } from "../../shared/cartridge-schema.js";
import { formatLocalDateTime } from "../../shared/format-time.js";
import { apiFetch } from "../api.js";

interface WorkspaceViewProps {
  readonly starters: readonly CartridgeBundle[];
  readonly activeBundle: CartridgeBundle;
  readonly onSelectBundle: (bundle: CartridgeBundle) => void;
  readonly signedIn?: boolean;
  readonly initialThreadId?: string | null;
  readonly pendingTopic?: string | null;
  readonly onClearLaunchState?: () => void;
}

type ViewMode = "chat" | "split" | "graph";

interface ThreadSummary {
  readonly id: string;
  readonly title: string;
  readonly mode: string;
  readonly lastActivityAt: number;
  readonly expiresAt?: number;
}

interface ModelItem {
  readonly id: string;
  readonly contextLength?: number | undefined;
}

interface CreditsSummary {
  readonly percentUsed: number;
  readonly byokSaved: boolean;
}

interface LocalMessage {
  readonly id: string;
  readonly role: "user" | "system" | "assistant";
  readonly text: string;
  readonly createdAtMs: number;
}

function truncateLabel(label: string, maxLen = 18): string {
  if (label.length <= maxLen) {
    return label;
  }
  const clipped = label.slice(0, maxLen - 1);
  const lastSpace = clipped.lastIndexOf(" ");
  const clean = lastSpace >= 8 ? clipped.slice(0, lastSpace) : clipped;
  return `${clean}...`;
}

function nodeStroke(isActive: boolean, isVisited: boolean, isTerminal: boolean): string {
  if (isActive) return "var(--amber)";
  if (isVisited) return "var(--accent)";
  if (isTerminal) return "var(--sage)";
  return "var(--border-strong)";
}

/**
 * Three-column PrismOar Workspace matching the main-screen wireframe:
 * - Left: threads, + Start New Path, suggested next, FTS5 search & JSON portability
 * - Center: stacked live mindmap/decision graph ABOVE conversation thread
 * - Right: active node inspector, branch probability bars, attached docs, 24h Git snapshot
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
  const [viewMode, setViewMode] = useState<ViewMode>("split");
  const [selectedNodeId, setSelectedNodeId] = useState<string>(
    activeBundle.graph.nodes[0]?.id ?? "",
  );
  const [visitedNodeIds, setVisitedNodeIds] = useState<ReadonlySet<string>>(
    () => new Set<string>(activeBundle.graph.nodes[0] ? [activeBundle.graph.nodes[0].id] : []),
  );
  const [selectedFileIdx, setSelectedFileIdx] = useState<number>(0);
  const [input, setInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchNote, setSearchNote] = useState<string | null>(null);
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [lastRequestId, setLastRequestId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [threads, setThreads] = useState<readonly ThreadSummary[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [models, setModels] = useState<readonly ModelItem[]>([]);
  const [selectedModel, setSelectedModel] = useState<string>("sarvam-105b");
  const [credits, setCredits] = useState<CreditsSummary | null>(null);
  const [messages, setMessages] = useState<readonly LocalMessage[]>([
    {
      id: "init-1",
      role: "system",
      text: `Loaded "${activeBundle.title}" (${activeBundle.mode}). Click nodes in the map above to track covered paths.${signedIn ? " Live chat is connected." : " Sign in for persistent threads and AI turns."}`,
      createdAtMs: Date.now(),
    },
  ]);

  useEffect(() => {
    if (!signedIn) {
      return;
    }
    async function loadLiveWorkspace(): Promise<void> {
      const [thrRes, modRes, credRes] = await Promise.all([
        apiFetch<readonly ThreadSummary[]>("/api/threads"),
        apiFetch<{ models: readonly ModelItem[] }>("/api/models"),
        apiFetch<CreditsSummary>("/api/me/credits"),
      ]);
      if (thrRes.ok && thrRes.envelope?.data) {
        setThreads(thrRes.envelope.data);
      }
      if (modRes.ok && modRes.envelope?.data?.models) {
        setModels(modRes.envelope.data.models);
        if (modRes.envelope.data.models[0]?.id) {
          setSelectedModel(modRes.envelope.data.models[0].id);
        }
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
      setMessages([
        {
          id: `topic-${Date.now()}`,
          role: "system",
          text: `Ready to start your path on "${pendingTopic}". Press Send to begin.`,
          createdAtMs: Date.now(),
        },
      ]);
      onClearLaunchState?.();
    } else if (signedIn && initialThreadId !== null) {
      void handleOpenThread(initialThreadId);
      onClearLaunchState?.();
    }
  }, [pendingTopic, initialThreadId, signedIn]);

  const nodes = activeBundle.graph.nodes;
  const activeNode: GraphNode | undefined =
    nodes.find((n) => n.id === selectedNodeId) ?? nodes[0];
  const outbound = activeBundle.graph.edges.filter((e) => e.src === activeNode?.id);

  // Clean horizontal-staggered layout across the wide mindmap canvas
  const positions = new Map<string, { readonly x: number; readonly y: number }>();
  nodes.forEach((node, idx) => {
    const step = nodes.length > 1 ? 520 / (nodes.length - 1) : 0;
    const x = 90 + idx * step;
    const y = idx % 2 === 0 ? 74 : 152;
    positions.set(node.id, { x, y });
  });

  function selectNode(nodeId: string): void {
    setSelectedNodeId(nodeId);
    setVisitedNodeIds((prev) => {
      const next = new Set(prev);
      next.add(nodeId);
      return next;
    });
  }

  function handleSwitchStarter(bundle: CartridgeBundle): void {
    if (bundle.id === activeBundle.id) {
      return;
    }
    const hasLocalNotes = !signedIn && messages.some((m) => m.role === "user");
    if (hasLocalNotes && !window.confirm("Switch starters and clear your unsaved local notes?")) {
      return;
    }
    onSelectBundle(bundle);
    const firstId = bundle.graph.nodes[0]?.id ?? "";
    setSelectedNodeId(firstId);
    setVisitedNodeIds(new Set(firstId ? [firstId] : []));
    setSelectedFileIdx(0);
    setExportStatus(null);
    setMessages([
      {
        id: `switch-${Date.now()}`,
        role: "system",
        text: `Switched to "${bundle.title}" (${bundle.mode}).`,
        createdAtMs: Date.now(),
      },
    ]);
  }

  async function handleOpenThread(threadId: string): Promise<void> {
    const res = await apiFetch<{
      messages: ReadonlyArray<{ id: string; role: string; contentText: string; createdAt: number }>;
    }>(`/api/threads/${threadId}`);
    if (res.ok && res.envelope?.data) {
      setActiveThreadId(threadId);
      setLastRequestId(res.envelope.requestId);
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

  async function handleNewThread(): Promise<void> {
    if (!signedIn) {
      setInput("");
      setMessages([
        {
          id: `new-${Date.now()}`,
          role: "system",
          text: "Started a fresh local note thread.",
          createdAtMs: Date.now(),
        },
      ]);
      return;
    }
    const res = await apiFetch<ThreadSummary>("/api/threads", {
      method: "POST",
      body: JSON.stringify({ mode: activeBundle.mode, starterId: activeBundle.id }),
    });
    if (res.ok && res.envelope?.data) {
      const created = res.envelope.data;
      setThreads((prev) => [created, ...prev]);
      setActiveThreadId(created.id);
      setLastRequestId(res.envelope.requestId);
      setMessages([
        {
          id: `thr-init-${Date.now()}`,
          role: "system",
          text: `Created thread (${created.mode}). Ask your first question to generate a short title.`,
          createdAtMs: Date.now(),
        },
      ]);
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
      const topBranch = [...outbound].sort((a, b) => b.probability - a.probability)[0];
      const guidance =
        topBranch !== undefined
          ? `On "${activeNode?.label ?? "this node"}" (${activeNode?.kind ?? "step"}), probe "${topBranch.label}" (${Math.round(topBranch.probability * 100)}%) next. Sign in for live AI turns.`
          : `Reached terminal node "${activeNode?.label ?? "complete"}". Export your JSON snapshot or start another path.`;
      setMessages((prev) => [
        ...prev,
        { id: `u-${now}`, role: "user", text: trimmed, createdAtMs: now },
        { id: `s-${now + 1}`, role: "system", text: guidance, createdAtMs: now + 1 },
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
        setThreads((prev) => [created.envelope!.data!, ...prev]);
      }

      setMessages((prev) => [...prev, { id: `u-${now}`, role: "user", text: trimmed, createdAtMs: now }]);
      setInput("");
      const chosenMeta = models.find((m) => m.id === selectedModel);
      const turnRes = await apiFetch<{
        title: string;
        assistantMessage: { id: string; contentText: string; createdAt: number };
      }>(`/api/threads/${threadId}/turn`, {
        method: "POST",
        body: JSON.stringify({
          message: trimmed,
          model: selectedModel,
          contextLength: chosenMeta?.contextLength ?? 128000,
          activeNodeContext: `${activeNode?.id ?? ""}: ${activeNode?.label ?? ""}`,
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
      setSearchNote("Open a saved thread to search transcript (FTS5).");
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
        bundle: activeBundle,
        visitedNodes: [...visitedNodeIds],
        messages,
      },
      null,
      2,
    );
    const blob = new Blob([payload], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${activeBundle.id}.json`;
    link.click();
    URL.revokeObjectURL(url);
    setExportStatus(`Saved ${activeBundle.id}.json`);
  }

  const coveragePct = nodes.length > 0 ? Math.round((visitedNodeIds.size / nodes.length) * 100) : 0;

  return (
    <section className="ws-shell">
      <div className="ws-toolbar">
        <div className="ws-seg" role="group" aria-label="Workspace layout">
          {(
            [
              ["chat", "Chat"],
              ["split", "Split View"],
              ["graph", "Graph"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`ws-seg-btn${viewMode === id ? " active" : ""}`}
              onClick={() => setViewMode(id)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="ws-toolbar-right">
          {signedIn && models.length > 0 && (
            <select
              className="text-input ws-model-select"
              value={selectedModel}
              onChange={(e) => setSelectedModel(e.target.value)}
              aria-label="Chat model"
            >
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.id}
                </option>
              ))}
            </select>
          )}
          {signedIn && credits !== null && (
            <span className="tile-tag">
              {credits.byokSaved ? "BYOK active" : `credits: ${credits.percentUsed}% used`}
            </span>
          )}
          <button type="button" className="btn btn-sm btn-primary" onClick={handleExportJson}>
            Export Snapshot
          </button>
        </div>
      </div>

      <div className="ws-3col">
        {/* LEFT SIDEBAR: Threads, suggestions, search & portability */}
        <aside className="ws-col ws-sidebar">
          <div className="panel">
            <div className="panel-body">
              <div className="starter-meta">LEARNING THREADS</div>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => void handleNewThread()}
              >
                + Start New Path / Topic
              </button>

              <div className="ws-list">
                {signedIn && threads.length > 0
                  ? threads.slice(0, 6).map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        className={`ws-thread-item${activeThreadId === t.id ? " active" : ""}`}
                        onClick={() => void handleOpenThread(t.id)}
                      >
                        <strong>{t.title}</strong>
                        <span className="starter-meta">
                          {t.mode} · {formatLocalDateTime(t.lastActivityAt)}
                        </span>
                      </button>
                    ))
                  : starters.map((s) => (
                      <button
                        key={s.id}
                        type="button"
                        className={`ws-thread-item${s.id === activeBundle.id ? " active" : ""}`}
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
              <div className="starter-meta">PORTABILITY &amp; SEARCH</div>
              <form className="compose-row" onSubmit={(e) => void handleSearchTranscript(e)}>
                <input
                  type="text"
                  className="text-input"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="FTS5 search..."
                  aria-label="Search transcript"
                />
                <button type="submit" className="btn btn-sm">
                  Go
                </button>
              </form>
              {searchNote !== null && <span className="starter-meta">{searchNote}</span>}
              <button type="button" className="btn btn-sm" onClick={handleExportJson}>
                Export JSON Bundle
              </button>
            </div>
          </div>
        </aside>

        {/* CENTER COLUMN: Live Mindmap ABOVE Conversation */}
        <div className="ws-col ws-center">
          {viewMode !== "chat" && (
            <div className="panel">
              <div className="panel-head">
                <strong>
                  DECISION MAP · {activeBundle.mode}
                </strong>
                <span className="starter-meta">
                  covered {visitedNodeIds.size}/{nodes.length} ({coveragePct}%)
                </span>
              </div>
              <div className="panel-body">
                <svg className="graph-svg ws-graph-svg" viewBox="0 0 700 220" role="img" aria-label="Decision mindmap">
                  {activeBundle.graph.edges.map((edge) => {
                    const from = positions.get(edge.src);
                    const to = positions.get(edge.dst);
                    if (from === undefined || to === undefined) {
                      return null;
                    }
                    const traversed = visitedNodeIds.has(edge.src) && visitedNodeIds.has(edge.dst);
                    const midX = (from.x + to.x) / 2;
                    const midY = (from.y + to.y) / 2;
                    const d = `M ${from.x + 58} ${from.y} L ${midX} ${from.y} L ${midX} ${to.y} L ${to.x - 58} ${to.y}`;
                    return (
                      <g key={`${edge.src}-${edge.dst}`}>
                        <path
                          d={d}
                          fill="none"
                          stroke={traversed ? "var(--accent)" : "var(--border-strong)"}
                          strokeWidth={traversed ? 2.4 : 1.5}
                          strokeDasharray={traversed ? undefined : "5 4"}
                        />
                        <text
                          x={midX}
                          y={midY - 6}
                          textAnchor="middle"
                          fill="var(--text-muted)"
                          fontSize="10"
                          fontFamily="monospace"
                        >
                          {Math.round(edge.probability * 100)}%
                        </text>
                      </g>
                    );
                  })}

                  {nodes.map((node) => {
                    const pos = positions.get(node.id);
                    if (pos === undefined) {
                      return null;
                    }
                    const isActive = node.id === activeNode?.id;
                    const isVisited = visitedNodeIds.has(node.id);
                    const isTerminal = node.kind === "terminal";
                    return (
                      <g
                        key={node.id}
                        role="button"
                        tabIndex={0}
                        aria-label={`${node.label} (${node.kind})`}
                        onClick={() => selectNode(node.id)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            selectNode(node.id);
                          }
                        }}
                        style={{ cursor: "pointer" }}
                      >
                        <rect
                          x={pos.x - 60}
                          y={pos.y - 24}
                          width={120}
                          height={48}
                          rx={8}
                          fill={
                            isActive
                              ? "var(--change-soft)"
                              : isVisited
                                ? "var(--accent-soft)"
                                : "var(--bg-inset)"
                          }
                          stroke={nodeStroke(isActive, isVisited, isTerminal)}
                          strokeWidth={isActive ? 2.2 : 1.3}
                        />
                        <text
                          x={pos.x}
                          y={pos.y - 4}
                          textAnchor="middle"
                          fill="var(--text)"
                          fontSize="10"
                          fontWeight="600"
                        >
                          {truncateLabel(node.label, 18)}
                        </text>
                        <text
                          x={pos.x}
                          y={pos.y + 12}
                          textAnchor="middle"
                          fill="var(--text-muted)"
                          fontSize="9"
                          fontFamily="monospace"
                        >
                          {isActive ? "active" : isVisited ? "covered" : "unprobed"}
                        </text>
                      </g>
                    );
                  })}
                </svg>
                <span className="starter-meta">
                  Solid = covered path · Dashed = unprobed branch · Click any node to inspect
                </span>
              </div>
            </div>
          )}

          {viewMode !== "graph" && (
            <div className="panel">
              <div className="panel-head">
                <strong>CONVERSATION THREAD</strong>
                <span className="starter-meta">
                  {lastRequestId !== null ? `req: ${lastRequestId.slice(0, 8)}` : activeNode?.label ?? ""}
                </span>
              </div>
              <div className="panel-body">
                <div className="msg-list">
                  {messages.map((msg) => (
                    <div key={msg.id} className={`msg-item ${msg.role}`}>
                      <div className="msg-meta">
                        <span>{msg.role === "user" ? "you" : "prismoar"}</span>
                        <span>{formatLocalDateTime(msg.createdAtMs)}</span>
                      </div>
                      <div>{msg.text}</div>
                    </div>
                  ))}
                </div>

                <form className="compose-row" onSubmit={(e) => void handleSubmit(e)}>
                  <input
                    type="text"
                    className="text-input"
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    placeholder="Ask a question, test a hypothesis, or pick a node to probe..."
                  />
                  <button type="submit" className="btn btn-primary" disabled={sending}>
                    {sending ? "..." : "Send"}
                  </button>
                </form>
              </div>
            </div>
          )}
        </div>

        {/* RIGHT INSPECTOR: Node probabilities, docs & snapshot status */}
        <aside className="ws-col ws-inspector">
          <div className="panel">
            <div className="panel-head">
              <strong>INSPECTOR: {activeNode?.label ? truncateLabel(activeNode.label, 16) : "Node"}</strong>
            </div>
            <div className="panel-body">
              <div className="starter-meta">OUTBOUND BRANCHES</div>
              {outbound.length > 0 ? (
                <div className="ws-list">
                  {outbound.map((edge) => {
                    const pct = Math.round(edge.probability * 100);
                    return (
                      <button
                        key={`${edge.src}-${edge.dst}`}
                        type="button"
                        className="ws-branch-bar"
                        onClick={() => selectNode(edge.dst)}
                      >
                        <div className="ws-branch-row">
                          <span>{edge.label}</span>
                          <span>{pct}%</span>
                        </div>
                        <div className="meter-track">
                          <div className="meter-fill" style={{ width: `${pct}%` }} />
                        </div>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <p className="starter-meta">Terminal node reached. Export snapshot or pick another path.</p>
              )}
            </div>
          </div>

          <div className="panel">
            <div className="panel-body">
              <div className="starter-meta">NODE DOCS</div>
              {activeBundle.files.length > 0 && (
                <>
                  <div className="hero-actions">
                    {activeBundle.files.map((file, idx) => (
                      <button
                        key={file.path}
                        type="button"
                        className={`btn btn-sm${idx === selectedFileIdx ? " btn-primary" : ""}`}
                        onClick={() => setSelectedFileIdx(idx)}
                      >
                        {file.path}
                      </button>
                    ))}
                  </div>
                  <pre className="file-preview">
                    {(activeBundle.files[selectedFileIdx] ?? activeBundle.files[0])?.content ?? ""}
                  </pre>
                </>
              )}
            </div>
          </div>

          <div className="panel">
            <div className="panel-body">
              <div className="starter-meta">GIT SNAPSHOT (24H)</div>
              <div className="starter-meta">
                {activeBundle.files.length} text/doc files · UTF-8 only
              </div>
              {exportStatus !== null && <span className="tile-tag">{exportStatus}</span>}
            </div>
          </div>
        </aside>
      </div>
    </section>
  );
}
