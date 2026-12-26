import { useState, type FormEvent, type ReactElement } from "react";
import type { CartridgeBundle } from "../../shared/cartridge-schema.js";
import { normalizedEntropy } from "../../shared/entropy.js";
import { formatLocalDateTime } from "../../shared/format-time.js";

export interface RecentPathSummary {
  readonly id: string;
  readonly title: string;
  readonly mode: string;
  readonly lastActivityAt: number;
}

interface BlueprintLandingProps {
  readonly starters: readonly CartridgeBundle[];
  readonly signedIn: boolean;
  readonly recentPaths: readonly RecentPathSummary[];
  readonly onStartCustomPath: (topic: string, mode: CartridgeBundle["mode"]) => void;
  readonly onOpenRecentPath: (threadId: string) => void;
  readonly onOpenStarter: (bundle: CartridgeBundle) => void;
  readonly onOpenDiff: () => void;
}

interface PreviewFile {
  readonly path: string;
  readonly body: string;
}

interface CheckpointStep {
  readonly hash: string;
  readonly label: string;
  readonly detail: string;
}

const PREVIEW_FILES: readonly PreviewFile[] = [
  {
    path: "manifest.json",
    body: '{\n  "format": "prismoar.v1",\n  "mode": "diagnose",\n  "textOnly": true\n}',
  },
  {
    path: "graph.json",
    body: '{\n  "nodes": 4,\n  "edges": 4,\n  "maxDepth": 3,\n  "acyclic": true\n}',
  },
  {
    path: "nodes/symptom.md",
    body: "# Elevated 502 Spike\n\nEdge traffic returned intermittent 502 responses after rollout.",
  },
  {
    path: "patches/fix.diff",
    body: "--- a/resolver.conf\n+++ b/resolver.conf\n-timeout_ms = 5000\n+timeout_ms = 1200",
  },
];

const CHECKPOINTS: readonly CheckpointStep[] = [
  {
    hash: "a1b2c3d",
    label: "1. Starter loaded",
    detail: "Loaded Outage Root-Cause Lab bundle in browser (0 ms Worker CPU).",
  },
  {
    hash: "d4e5f6a",
    label: "2. Prism branch scored",
    detail: "Calibrated probabilities updated: DNS 0.55, Pool 0.45.",
  },
  {
    hash: "7b8c9d0",
    label: "3. Compaction point",
    detail: "Summarized older turns while preserving searchable FTS5 archive.",
  },
  {
    hash: "f0e1d2c",
    label: "4. On-demand Git snapshot",
    detail: "Text/doc bundle validated (24h fixed TTL, canonical hash guard).",
  },
];

/**
 * Low-glare blueprint overview with three interactive micro-world tiles
 * and curated developer/system-design starter bundles.
 *
 * Example:
 * ```tsx
 * <BlueprintLanding starters={starters} onOpenStarter={open} onOpenDiff={goDiff} />
 * ```
 */
export function BlueprintLanding({
  starters,
  signedIn,
  recentPaths,
  onStartCustomPath,
  onOpenRecentPath,
  onOpenStarter,
  onOpenDiff,
}: BlueprintLandingProps): ReactElement {
  const [weights, setWeights] = useState<readonly [number, number, number]>([55, 30, 15]);
  const [activeFileIdx, setActiveFileIdx] = useState(0);
  const [stepIdx, setStepIdx] = useState(1);
  const [customTopic, setCustomTopic] = useState("");
  const [customMode, setCustomMode] = useState<CartridgeBundle["mode"]>("guided_chat");

  const entropy = normalizedEntropy(weights);
  const totalWeight = weights.reduce((acc, w) => acc + w, 0) || 1;
  const activeFile = PREVIEW_FILES[activeFileIdx] ?? PREVIEW_FILES[0];
  const activeStep = CHECKPOINTS[stepIdx] ?? CHECKPOINTS[0];

  function handleCustomSubmit(e: FormEvent): void {
    e.preventDefault();
    const trimmed = customTopic.trim();
    if (trimmed.length === 0) {
      return;
    }
    onStartCustomPath(trimmed, customMode);
  }

  function updateWeight(idx: 0 | 1 | 2, value: number): void {
    setWeights((prev) => {
      const next: [number, number, number] = [prev[0], prev[1], prev[2]];
      next[idx] = value;
      return next;
    });
  }

  return (
    <section>
      <header className="hero">
        <div className="hero-hatch" aria-hidden="true">
          PrismOar
        </div>
        <div className="hero-content">
          <span className="eyebrow">Interactive Learning Workspace</span>
          <h1>Think in branches, not scrolling walls of chat.</h1>
          <p>
            Learn outage debugging and system design step by step. Type any topic
            to start a new learning path, or pick one of the starter scenarios below.
          </p>
          <form className="compose-row" style={{ marginBottom: "12px" }} onSubmit={handleCustomSubmit}>
            <input
              type="text"
              className="text-input"
              aria-label="What do you want to learn?"
              value={customTopic}
              onChange={(e) => setCustomTopic(e.target.value)}
              placeholder="What do you want to learn? (e.g., Design a rate limiter, Debug Postgres locks)"
            />
            <button type="submit" className="btn btn-primary" disabled={customTopic.trim().length === 0}>
              Start Learning Path
            </button>
          </form>
          <div className="hero-actions" style={{ marginBottom: "16px" }}>
            {(
              [
                ["guided_chat", "Guided Chat"],
                ["diagnose", "Diagnose"],
                ["quest", "Quest"],
              ] as const
            ).map(([modeId, modeLabel]) => (
              <button
                key={modeId}
                type="button"
                className={`btn btn-sm${customMode === modeId ? " btn-primary" : ""}`}
                onClick={() => setCustomMode(modeId)}
              >
                {modeLabel}
              </button>
            ))}
          </div>
          <div className="hero-actions">
            <button
              type="button"
              className="btn btn-sm"
              disabled={starters[0] === undefined}
              onClick={() => {
                if (starters[0] !== undefined) {
                  onOpenStarter(starters[0]);
                }
              }}
            >
              Open Starter Workspace
            </button>
            <button type="button" className="btn btn-sm" onClick={onOpenDiff}>
              Try Split Diff Viewer
            </button>
          </div>
        </div>
      </header>

      {signedIn && (
        <>
          <div className="section-title">
            <h2>Your Recent Paths</h2>
            <span className="section-sub">
              {recentPaths.length > 0 ? "pick up where you left off" : "no saved paths yet — start one above"}
            </span>
          </div>
          {recentPaths.length > 0 && (
            <div className="tile-grid">
              {recentPaths.slice(0, 6).map((path) => (
                <div className="starter-card" key={path.id}>
                  <div>
                    <span className="tile-tag">{path.mode}</span>
                    <h3>{path.title}</h3>
                    <p className="starter-meta">{formatLocalDateTime(path.lastActivityAt)}</p>
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => onOpenRecentPath(path.id)}
                  >
                    Continue Path
                  </button>
                </div>
              ))}
            </div>
          )}
        </>
      )}

      <div className="section-title">
        <h2>Starter Paths</h2>
        <span className="section-sub">recommended starting points</span>
      </div>

      <div className="tile-grid">
        {starters.map((bundle) => (
          <div className="starter-card" key={bundle.id}>
            <div>
              <span className="tile-tag">{bundle.mode}</span>
              <h3>{bundle.title}</h3>
              <p className="starter-meta">
                {bundle.graph.nodes.length} nodes · {bundle.graph.edges.length} edges ·{" "}
                {bundle.files.length} text files
              </p>
            </div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => onOpenStarter(bundle)}
            >
              Launch in Workspace
            </button>
          </div>
        ))}
      </div>

      <div className="section-title">
        <h2>Interactive Blueprint Primitives</h2>
        <span className="section-sub">0 ms Worker CPU · runs locally in browser</span>
      </div>

      <div className="tile-grid">
        <div className="tile">
          <div className="tile-head">
            <span className="tile-tag">DecisionRamp()</span>
            <span className="starter-meta" title="Normalized Shannon entropy (0 = certain, 1 = even split)">
              uncertainty {entropy.toFixed(2)}
            </span>
          </div>
          <div className="tower-chart" aria-label="Calibrated probability towers">
            {(["DNS", "Pool", "Cache"] as const).map((label, i) => {
              const raw = weights[i] ?? 0;
              const pct = Math.round((raw / totalWeight) * 100);
              const barColor = i === 0 ? "var(--accent)" : i === 1 ? "var(--teal)" : "var(--amber)";
              return (
                <div className="tower-col" key={label}>
                  <span className="tower-label">{pct}%</span>
                  <div
                    className="tower-bar"
                    style={{
                      height: `${Math.max(8, pct)}%`,
                      background: barColor,
                    }}
                  />
                  <span className="tower-label">{label}</span>
                </div>
              );
            })}
          </div>
          <div className="slider-row">
            <span>DNS</span>
            <input
              type="range"
              aria-label="DNS probability weight"
              min={0}
              max={100}
              value={weights[0]}
              onChange={(e) => updateWeight(0, Number(e.target.value))}
            />
            <span>{weights[0]}</span>
          </div>
          <div className="slider-row">
            <span>Pool</span>
            <input
              type="range"
              aria-label="Pool probability weight"
              min={0}
              max={100}
              value={weights[1]}
              onChange={(e) => updateWeight(1, Number(e.target.value))}
            />
            <span>{weights[1]}</span>
          </div>
          <div className="slider-row">
            <span>Cache</span>
            <input
              type="range"
              aria-label="Cache probability weight"
              min={0}
              max={100}
              value={weights[2]}
              onChange={(e) => updateWeight(2, Number(e.target.value))}
            />
            <span>{weights[2]}</span>
          </div>
        </div>

        <div className="tile">
          <div className="tile-head">
            <span className="tile-tag">BundleDeck()</span>
            <span className="starter-meta">text/doc only</span>
          </div>
          <div className="file-deck">
            {PREVIEW_FILES.map((file, idx) => (
              <button
                key={file.path}
                type="button"
                className={`file-tab${idx === activeFileIdx ? " active" : ""}`}
                onClick={() => setActiveFileIdx(idx)}
              >
                <span>{file.path}</span>
                <span>{idx === activeFileIdx ? "open" : "view"}</span>
              </button>
            ))}
          </div>
          <pre className="file-preview">{activeFile?.body ?? ""}</pre>
        </div>

        <div className="tile">
          <div className="tile-head">
            <span className="tile-tag">CheckpointScrubber()</span>
            <span className="starter-meta">24h Git TTL</span>
          </div>
          <div className="scrubber-card">
            <div className="scrubber-hash">commit {activeStep?.hash}</div>
            <strong>{activeStep?.label}</strong>
            <p className="starter-meta">{activeStep?.detail}</p>
            <div className="scrubber-dots">
              {CHECKPOINTS.map((step, idx) => (
                <button
                  key={step.hash}
                  type="button"
                  className={`scrubber-dot${idx === stepIdx ? " active" : ""}`}
                  aria-label={step.label}
                  title={step.label}
                  onClick={() => setStepIdx(idx)}
                />
              ))}
            </div>
          </div>
          <div className="hero-actions">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setStepIdx((prev) => Math.max(0, prev - 1))}
            >
              Prev
            </button>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => setStepIdx((prev) => (prev + 1) % CHECKPOINTS.length)}
            >
              Step Forward
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
