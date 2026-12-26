import { useState, type FormEvent, type ReactElement } from "react";
import type { CartridgeBundle, GraphNode } from "../../shared/cartridge-schema.js";
import { formatLocalDateTime } from "../../shared/format-time.js";

interface WorkspaceViewProps {
  readonly starters: readonly CartridgeBundle[];
  readonly activeBundle: CartridgeBundle;
  readonly onSelectBundle: (bundle: CartridgeBundle) => void;
}

interface LocalMessage {
  readonly id: string;
  readonly role: "user" | "system";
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
}: WorkspaceViewProps): ReactElement {
  const [selectedNodeId, setSelectedNodeId] = useState<string>(
    activeBundle.graph.nodes[0]?.id ?? "",
  );
  const [input, setInput] = useState("");
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [messages, setMessages] = useState<readonly LocalMessage[]>([
    {
      id: "init-1",
      role: "system",
      text: `Loaded "${activeBundle.title}" (${activeBundle.mode}). Click any graph node to inspect its outbound branches. Live LLM/OAuth wiring lands in the next backend slices.`,
      createdAtMs: Date.now(),
    },
  ]);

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
    onSelectBundle(bundle);
    setSelectedNodeId(bundle.graph.nodes[0]?.id ?? "");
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

  function handleSubmit(e: FormEvent): void {
    e.preventDefault();
    const trimmed = input.trim();
    if (trimmed.length === 0) {
      return;
    }
    const now = Date.now();
    setMessages((prev) => [
      ...prev,
      { id: `u-${now}`, role: "user", text: trimmed, createdAtMs: now },
      {
        id: `s-${now + 1}`,
        role: "system",
        text: `Recorded note on node "${activeNode?.label ?? "unknown"}" (local preview mode — no API tokens spent).`,
        createdAtMs: now + 1,
      },
    ]);
    setInput("");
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
                    onClick={() => setSelectedNodeId(node.id)}
                    style={{ cursor: "pointer" }}
                  >
                    <rect
                      x={pos.x - 52}
                      y={pos.y - 22}
                      width={104}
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
                      {node.label.slice(0, 16)}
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
              {outbound.length > 0 && (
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
            <strong>Notes &amp; Turn Preview</strong>
            <span className="starter-meta">system local time</span>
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

            <form className="compose-row" onSubmit={handleSubmit}>
              <input
                type="text"
                className="text-input"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="Add a hypothesis or question on the active node..."
              />
              <button type="submit" className="btn btn-primary">
                Send
              </button>
            </form>

            {activeBundle.files[0] !== undefined && (
              <div>
                <div className="starter-meta" style={{ marginBottom: "6px" }}>
                  Attached doc preview: {activeBundle.files[0].path}
                </div>
                <pre className="file-preview">{activeBundle.files[0].content}</pre>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
