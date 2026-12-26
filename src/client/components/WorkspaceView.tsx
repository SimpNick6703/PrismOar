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

interface ThreadSummary {
  readonly id: string;
  readonly title: string;
  readonly mode: string;
  readonly lastActivityAt: number;
}

interface ModelItem {
  readonly id: string;
  readonly contextLength?: number | undefined;
}

interface LocalMessage {
  readonly id: string;
  readonly role: "user" | "system" | "assistant";
  readonly text: string;
  readonly createdAtMs: number;
}

function edgeDash(mode: CartridgeBundle["mode"], probability: number): string | undefined {
  if (mode === "diagnose") {
    return probability < 0.5 ? "6 4" : undefined;
  }
  if (mode === "quest") {
    return "3 3";
  }
  return undefined;
}

function nodeColor(mode: CartridgeBundle["mode"], active: boolean): string {
  if (active) {
    return mode === "diagnose" ? "#f59e0b" : mode === "guided_chat" ? "#2dd4bf" : "#60a5fa";
  }
  return "rgba(148, 163, 184, 0.36)";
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

/**
 * Interactive local split Chat + Decision Graph workspace preview.
 * Displays all timestamps in the viewer's local system timezone.
 *
 * Example:
 * ```tsx
 * <WorkspaceView starters={list} activeBundle={current} onSelectBundle={setCurrent} />
 * ```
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
  const [selectedNodeId, setSelectedNodeId] = useState<string>(
    activeBundle.graph.nodes[0]?.id ?? "",
  );
  const [selectedFileIdx, setSelectedFileIdx] = useState<number>(0);
  const [input, setInput] = useState("");
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [lastRequestId, setLastRequestId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [threads, setThreads] = useState<readonly ThreadSummary[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [models, setModels] = useState<readonly ModelItem[]>([]);
  const [selectedModel, setSelectedModel] = useState<string>("sarvam-105b");
  const [messages, setMessages] = useState<readonly LocalMessage[]>([
    {
      id: "init-1",
      role: "system",
      text: `Loaded "${activeBundle.title}" (${activeBundle.mode}). Click any graph node to inspect its outbound branches.${signedIn ? " Live chat is connected." : " Sign in for persistent threads and AI turns."}`,
      createdAtMs: Date.now(),
    },
  ]);

  useEffect(() => {
    if (!signedIn) {
      return;
    }
    async function loadLiveWorkspace(): Promise<void> {
      const [thrRes, modRes] = await Promise.all([
        apiFetch<readonly ThreadSummary[]>("/api/threads"),
        apiFetch<{ models: readonly ModelItem[] }>("/api/models"),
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
          text: `Created thread (${created.mode}). Ask your first question to generate a concise title.`,
          createdAtMs: Date.now(),
        },
      ]);
    }
  }

  const nodes = activeBundle.graph.nodes;
  const activeNode: GraphNode | undefined =
    nodes.find((n) => n.id === selectedNodeId) ?? nodes[0];
  const outbound = activeBundle.graph.edges.filter((e) => e.src === activeNode?.id);

  const positions = new Map<string, { readonly x: number; readonly y: number }>();
  nodes.forEach((node, idx) => {
    const step = nodes.length > 1 ? 360 / (nodes.length - 1) : 0;
    const x = 60 + idx * step;
    const y = idx % 2 === 0 ? 105 : 195;
    positions.set(node.id, { x, y });
  });

  function handleSwitch(bundle: CartridgeBundle): void {
    if (bundle.id === activeBundle.id) {
      return;
    }
    const hasLocalNotes = !signedIn && messages.some((m) => m.role === "user");
    if (hasLocalNotes && !window.confirm("Switch starters and clear your unsaved local notes?")) {
      return;
    }
    onSelectBundle(bundle);
    setSelectedNodeId(bundle.graph.nodes[0]?.id ?? "");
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
          ? `On "${activeNode?.label ?? "this node"}" (${activeNode?.kind ?? "step"}), test the highest-weighted branch next: "${topBranch.label}" (${Math.round(topBranch.probability * 100)}%). Sign in for live AI mentor turns.`
          : `You are at terminal node "${activeNode?.label ?? "complete"}". Export your notes as JSON or launch another starter path to keep practicing.`;
      setMessages((prev) => [
        ...prev,
        { id: `u-${now}`, role: "user", text: trimmed, createdAtMs: now },
        {
          id: `s-${now + 1}`,
          role: "system",
          text: guidance,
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

  function handleExportJson(): void {
    const payload = JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        bundle: activeBundle,
        localMessages: messages,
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
    setExportStatus(`Exported ${activeBundle.id}.json at ${formatLocalDateTime(Date.now())}`);
  }

  return (
    <section>
      <div className="section-title">
        <h2>Interactive Workspace (Local Preview)</h2>
        <div className="hero-actions">
          {starters.map((s) => (
            <button
              key={s.id}
              type="button"
              className={`btn btn-sm${s.id === activeBundle.id ? " btn-primary" : ""}`}
              onClick={() => handleSwitch(s)}
            >
              {s.mode}: {s.title}
            </button>
          ))}
        </div>
      </div>

      <div className="workspace-grid">
        <div className="panel">
          <div className="panel-head">
            <strong>{activeBundle.title}</strong>
            <span className="tile-tag">mode: {activeBundle.mode}</span>
          </div>
          <div className="panel-body">
            <svg className="graph-svg" viewBox="0 0 480 280" role="img" aria-label="Decision graph">
              {activeBundle.graph.edges.map((edge) => {
                const from = positions.get(edge.src);
                const to = positions.get(edge.dst);
                if (from === undefined || to === undefined) {
                  return null;
                }
                const midX = (from.x + to.x) / 2;
                const midY = (from.y + to.y) / 2 - 8;
                return (
                  <g key={`${edge.src}-${edge.dst}`}>
                    <line
                      x1={from.x}
                      y1={from.y}
                      x2={to.x}
                      y2={to.y}
                      stroke="rgba(148,163,184,0.55)"
                      strokeWidth={edge.src === activeNode?.id ? 2.4 : 1.5}
                      strokeDasharray={edgeDash(activeBundle.mode, edge.probability)}
                    />
                    <text
                      x={midX}
                      y={midY}
                      textAnchor="middle"
                      fill="#94a3b8"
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
                const isSelected = node.id === activeNode?.id;
                return (
                  <g
                    key={node.id}
                    role="button"
                    tabIndex={0}
                    aria-label={`${node.label} (${node.kind})`}
                    onClick={() => setSelectedNodeId(node.id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setSelectedNodeId(node.id);
                      }
                    }}
                    style={{ cursor: "pointer" }}
                  >
                    <rect
                      x={pos.x - 58}
                      y={pos.y - 22}
                      width={116}
                      height={44}
                      rx={activeBundle.mode === "quest" ? 12 : 6}
                      fill={isSelected ? "rgba(37, 99, 235, 0.18)" : "rgba(15, 23, 42, 0.72)"}
                      stroke={nodeColor(activeBundle.mode, isSelected)}
                      strokeWidth={isSelected ? 2.2 : 1.2}
                    />
                    <text
                      x={pos.x}
                      y={pos.y - 3}
                      textAnchor="middle"
                      fill="#e2e8f0"
                      fontSize="10"
                      fontWeight="600"
                    >
                      {truncateLabel(node.label)}
                    </text>
                    <text
                      x={pos.x}
                      y={pos.y + 12}
                      textAnchor="middle"
                      fill="#94a3b8"
                      fontSize="9"
                      fontFamily="monospace"
                    >
                      {node.kind}
                    </text>
                  </g>
                );
              })}
            </svg>

            <div>
              <div className="starter-meta">
                Active node: <strong>{activeNode?.label}</strong> ({activeNode?.kind})
              </div>
              {outbound.length > 0 ? (
                <div className="hero-actions" style={{ marginTop: "8px" }}>
                  {outbound.map((edge) => (
                    <button
                      key={`${edge.src}-${edge.dst}`}
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setSelectedNodeId(edge.dst)}
                    >
                      {edge.label} ({Math.round(edge.probability * 100)}%)
                    </button>
                  ))}
                </div>
              ) : (
                <p className="starter-meta" style={{ marginTop: "8px" }}>
                  Path complete at terminal node. Export your bundle JSON or switch to another starter path.
                </p>
              )}
            </div>

            <div className="hero-actions">
              <button type="button" className="btn btn-sm btn-primary" onClick={handleExportJson}>
                Export Bundle JSON
              </button>
              {exportStatus !== null && <span className="starter-meta">{exportStatus}</span>}
            </div>
          </div>
        </div>

        <div className="panel">
          <div className="panel-head">
            <strong>{signedIn ? "Live Thread & Turns" : "Notes & Turn Preview"}</strong>
            <span className="starter-meta">
              {lastRequestId !== null ? `req: ${lastRequestId.slice(0, 8)}` : "system local time"}
            </span>
          </div>
          <div className="panel-body">
            {signedIn && (
              <div className="hero-actions">
                <button type="button" className="btn btn-sm" onClick={() => void handleNewThread()}>
                  New Thread
                </button>
                {models.length > 0 && (
                  <select
                    className="text-input"
                    style={{ width: "auto" }}
                    value={selectedModel}
                    onChange={(e) => setSelectedModel(e.target.value)}
                    aria-label="Select model"
                  >
                    {models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.id}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            )}
            {signedIn && threads.length > 0 && (
              <div className="hero-actions">
                {threads.slice(0, 5).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    className={`btn btn-sm${activeThreadId === t.id ? " btn-primary" : ""}`}
                    onClick={() => void handleOpenThread(t.id)}
                  >
                    {t.title}
                  </button>
                ))}
              </div>
            )}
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
                placeholder="Add a hypothesis or question on the active node..."
              />
              <button type="submit" className="btn btn-primary" disabled={sending}>
                {sending ? "..." : "Send"}
              </button>
            </form>

            {activeBundle.files.length > 0 && (
              <div>
                <div className="hero-actions" style={{ marginBottom: "6px" }}>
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
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
