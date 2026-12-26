import { useEffect, useState, type ReactElement } from "react";
import type { ApiEnvelope } from "../shared/api-envelope.js";
import type { CartridgeBundle } from "../shared/cartridge-schema.js";
import { formatLocalTime } from "../shared/format-time.js";
import { BlueprintLanding } from "./components/BlueprintLanding.js";
import { CircuitMiniGame } from "./components/CircuitMiniGame.js";
import { LegalPages } from "./components/LegalPages.js";
import { SplitDiffDemo } from "./components/SplitDiffDemo.js";
import { WorkspaceView } from "./components/WorkspaceView.js";

type RouteTab = "overview" | "workspace" | "diff" | "privacy" | "terms";

interface HealthState {
  readonly status: "loading" | "ok" | "error";
  readonly requestId: string | null;
  readonly checkedAt: string | null;
}

const STARTER_PATHS: readonly string[] = [
  "/starters/outage-root-cause-lab.json",
  "/starters/system-design-tradeoffs.json",
  "/starters/auth-edge-security.json",
];

function initialRoute(): RouteTab {
  const path = window.location.pathname;
  if (path === "/privacy") return "privacy";
  if (path === "/terms") return "terms";
  if (path === "/workspace") return "workspace";
  if (path === "/diff") return "diff";
  return "overview";
}

/**
 * Root PrismOar application shell with low-glare blueprint theme toggle,
 * client-side view navigation, live /api/health probe, and corner mini-game.
 *
 * Example:
 * ```tsx
 * <App />
 * ```
 */
export function App(): ReactElement {
  const [route, setRoute] = useState<RouteTab>(initialRoute);
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [starters, setStarters] = useState<readonly CartridgeBundle[]>([]);
  const [activeBundle, setActiveBundle] = useState<CartridgeBundle | null>(null);
  const [health, setHealth] = useState<HealthState>({
    status: "loading",
    requestId: null,
    checkedAt: null,
  });

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  useEffect(() => {
    let active = true;
    async function loadStarters(): Promise<void> {
      try {
        const responses = await Promise.all(
          STARTER_PATHS.map(async (url) => {
            const res = await fetch(url);
            if (!res.ok) {
              throw new Error(`Failed to fetch ${url}`);
            }
            return (await res.json()) as CartridgeBundle;
          }),
        );
        if (active) {
          setStarters(responses);
          setActiveBundle((prev) => prev ?? responses[0] ?? null);
        }
      } catch {
        // Leave starters empty if offline.
      }
    }
    void loadStarters();
    return () => {
      active = false;
    };
  }, []);

  async function checkHealth(): Promise<void> {
    setHealth((prev) => ({ ...prev, status: "loading" }));
    try {
      const res = await fetch("/api/health");
      const envelope = (await res.json()) as ApiEnvelope<{ readonly status: "ok" }>;
      setHealth({
        status: res.ok && envelope.success ? "ok" : "error",
        requestId: envelope.requestId,
        checkedAt: formatLocalTime(envelope.timestamp),
      });
    } catch {
      setHealth({
        status: "error",
        requestId: null,
        checkedAt: formatLocalTime(Date.now()),
      });
    }
  }

  useEffect(() => {
    void checkHealth();
  }, []);

  function navigate(next: RouteTab): void {
    setRoute(next);
    const nextPath = next === "overview" ? "/" : `/${next}`;
    window.history.replaceState(null, "", nextPath);
  }

  function handleOpenStarter(bundle: CartridgeBundle): void {
    setActiveBundle(bundle);
    navigate("workspace");
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <button type="button" className="brand" onClick={() => navigate("overview")}>
          <span className="brand-mark">PO</span>
          <span>PrismOar</span>
        </button>

        <nav className="nav-tabs" aria-label="Primary navigation">
          {(
            [
              ["overview", "Overview"],
              ["workspace", "Workspace"],
              ["diff", "Diff Viewer"],
              ["privacy", "Privacy"],
              ["terms", "Terms"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`nav-btn${route === id ? " active" : ""}`}
              onClick={() => navigate(id)}
            >
              {label}
            </button>
          ))}
        </nav>

        <div className="topbar-right">
          <button
            type="button"
            className="health-pill"
            title={
              health.requestId !== null
                ? `Request ID: ${health.requestId} (click to re-ping)`
                : "Click to re-ping /api/health"
            }
            onClick={() => void checkHealth()}
          >
            <span className={`health-dot${health.status === "error" ? " err" : ""}`} />
            <span>
              {health.status === "loading"
                ? "api: checking"
                : health.status === "ok"
                  ? `api: ok${health.checkedAt !== null ? ` · ${health.checkedAt}` : ""}`
                  : "api: error"}
            </span>
          </button>

          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setTheme((prev) => (prev === "dark" ? "light" : "dark"))}
          >
            {theme === "dark" ? "Soft Light" : "Low-Glare Dark"}
          </button>
        </div>
      </header>

      <main className="main-container">
        {route === "overview" && (
          <BlueprintLanding
            starters={starters}
            onOpenStarter={handleOpenStarter}
            onOpenDiff={() => navigate("diff")}
          />
        )}
        {route === "workspace" && activeBundle !== null && (
          <WorkspaceView
            starters={starters}
            activeBundle={activeBundle}
            onSelectBundle={setActiveBundle}
          />
        )}
        {route === "workspace" && activeBundle === null && (
          <p className="starter-meta">Loading starter bundles...</p>
        )}
        {route === "diff" && <SplitDiffDemo />}
        {route === "privacy" && <LegalPages kind="privacy" />}
        {route === "terms" && <LegalPages kind="terms" />}
      </main>

      <footer className="footer">
        <span>PrismOar · MIT License · Local system time display</span>
        <span>
          <a href="/llms.md">llms.md</a> · <a href="/robots.txt">robots.txt</a> ·{" "}
          <a href="/api/health">/api/health</a>
        </span>
      </footer>

      <CircuitMiniGame />
    </div>
  );
}
