import { useEffect, useState, type MouseEvent, type ReactElement } from "react";
import type { ApiEnvelope } from "../shared/api-envelope.js";
import type { CartridgeBundle } from "../shared/cartridge-schema.js";
import { formatLocalTime } from "../shared/format-time.js";
import { BlueprintLanding, type RecentPathSummary } from "./components/BlueprintLanding.js";
import { AdminConsole } from "./components/AdminConsole.js";
import { CircuitMiniGame } from "./components/CircuitMiniGame.js";
import { LegalPages } from "./components/LegalPages.js";
import { SettingsView } from "./components/SettingsView.js";
import { SplitDiffDemo } from "./components/SplitDiffDemo.js";
import { WorkspaceView } from "./components/WorkspaceView.js";
import { readCookie } from "./api.js";
import {
  isUnmodifiedPrimaryClick,
  pathToRoute,
  routeToPath,
  type RouteTab,
} from "./routes.js";

interface HealthState {
  readonly status: "loading" | "ok" | "error";
  readonly requestId: string | null;
  readonly checkedAt: string | null;
}

interface AuthProviderInfo {
  readonly id: string;
  readonly displayName: string;
  readonly iconKey: string;
}

interface MePayload {
  readonly user: {
    readonly id: string;
    readonly displayName: string;
    readonly avatarUrl: string | null;
  };
  readonly actualRole: "admin" | "user";
  readonly effectiveRole: "admin" | "user";
  readonly previewRole: "user" | null;
  readonly features?: {
    readonly userAuditLogEnabled?: boolean;
  };
}

const STARTER_PATHS: readonly string[] = [
  "/starters/outage-root-cause-lab.json",
  "/starters/system-design-tradeoffs.json",
  "/starters/auth-edge-security.json",
];

function initialRoute(): RouteTab {
  return pathToRoute(window.location.pathname);
}

/**
 * Root PrismOar application shell with low-glare blueprint theme toggle,
 * dynamic OAuth sign-in, server-enforced View As User ribbon, client-side
 * navigation, live /api/health probe, and corner mini-game.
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
  const [recentPaths, setRecentPaths] = useState<readonly RecentPathSummary[]>([]);
  const [pendingTopic, setPendingTopic] = useState<string | null>(null);
  const [launchThreadId, setLaunchThreadId] = useState<string | null>(null);
  const [providers, setProviders] = useState<readonly AuthProviderInfo[]>([]);
  const [me, setMe] = useState<MePayload | null>(null);
  const [authMenuOpen, setAuthMenuOpen] = useState(false);
  const [health, setHealth] = useState<HealthState>({
    status: "loading",
    requestId: null,
    checkedAt: null,
  });

  useEffect(() => {
    const onPopState = (): void => {
      setRoute(pathToRoute(window.location.pathname));
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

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

  async function loadAuth(): Promise<void> {
    try {
      const [provRes, meRes] = await Promise.all([
        fetch("/auth/providers"),
        fetch("/api/me"),
      ]);
      if (provRes.ok) {
        const provEnv = (await provRes.json()) as ApiEnvelope<readonly AuthProviderInfo[]>;
        if (provEnv.success && provEnv.data !== null) {
          setProviders(provEnv.data);
        }
      }
      if (meRes.ok) {
        const meEnv = (await meRes.json()) as ApiEnvelope<MePayload>;
        const activeMe = meEnv.success ? meEnv.data : null;
        setMe(activeMe);
        if (activeMe !== null) {
          const thrRes = await fetch("/api/threads?limit=6");
          if (thrRes.ok) {
            const thrEnv = (await thrRes.json()) as ApiEnvelope<readonly RecentPathSummary[]>;
            if (thrEnv.success && thrEnv.data !== null) {
              setRecentPaths(thrEnv.data);
            }
          }
        } else {
          setRecentPaths([]);
        }
      } else {
        setMe(null);
        setRecentPaths([]);
      }
    } catch {
      setMe(null);
    }
  }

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
    void loadAuth();
  }, []);

  useEffect(() => {
    if (!authMenuOpen) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        setAuthMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [authMenuOpen]);

  async function handleLogout(): Promise<void> {
    const csrf = readCookie("__Host-csrf");
    await fetch("/auth/logout", {
      method: "POST",
      headers: { "X-CSRF-Token": csrf },
    });
    setMe(null);
    setAuthMenuOpen(false);
    window.location.href = "/";
  }

  async function handleToggleViewAs(nextAction: "enter" | "exit"): Promise<void> {
    const csrf = readCookie("__Host-csrf");
    const path = nextAction === "enter" ? "/api/admin/view-as" : "/api/admin/view-as/exit";
    const res = await fetch(path, {
      method: "POST",
      headers: { "X-CSRF-Token": csrf },
    });
    if (res.ok) {
      await loadAuth();
    }
  }

  function navigate(next: RouteTab): void {
    setRoute(next);
    const nextPath = routeToPath(next);
    if (window.location.pathname !== nextPath) {
      window.history.pushState(null, "", nextPath);
    }
  }

  function handleNavClick(event: MouseEvent<HTMLAnchorElement>, next: RouteTab): void {
    if (!isUnmodifiedPrimaryClick(event)) {
      return;
    }
    event.preventDefault();
    navigate(next);
  }

  function handleOpenStarter(bundle: CartridgeBundle): void {
    setActiveBundle(bundle);
    setPendingTopic(null);
    setLaunchThreadId(null);
    navigate("workspace");
  }

  function handleStartCustomPath(topic: string, mode: CartridgeBundle["mode"]): void {
    const match = starters.find((s) => s.mode === mode) ?? starters[0] ?? null;
    if (match !== null) {
      setActiveBundle(match);
    }
    setLaunchThreadId(null);
    setPendingTopic(topic);
    navigate("workspace");
  }

  function handleOpenRecentPath(threadId: string): void {
    setPendingTopic(null);
    setLaunchThreadId(threadId);
    navigate("workspace");
  }

  return (
    <div className="app-shell">
      {me?.previewRole === "user" && (
        <div className="view-as-ribbon" role="status">
          <span>Viewing as User (admin routes return 403)</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void handleToggleViewAs("exit")}
          >
            Exit
          </button>
        </div>
      )}

      <header className="topbar">
        <a
          href="/"
          className="brand"
          onClick={(event) => handleNavClick(event, "overview")}
        >
          <img src="/favicon.svg" alt="" width="28" height="28" className="brand-mark-img" />
          <span>PrismOar</span>
        </a>

        <nav className="nav-tabs" aria-label="Primary navigation">
          {(
            [
              ["overview", "Overview"],
              ["workspace", "Workspace"],
              ["diff", "Diff Viewer"],
              ...(me !== null ? ([["settings", "Settings"]] as const) : []),
              ...(me?.effectiveRole === "admin" ? ([["admin", "Admin"]] as const) : []),
              ["privacy", "Privacy"],
              ["terms", "Terms"],
            ] as const
          ).map(([id, label]) => (
            <a
              key={id}
              href={routeToPath(id)}
              className={`nav-btn${route === id ? " active" : ""}`}
              aria-current={route === id ? "page" : undefined}
              onClick={(event) => handleNavClick(event, id)}
            >
              {label}
            </a>
          ))}
        </nav>

        <div className="topbar-right">
          <button
            type="button"
            className="health-pill"
            title={
              health.requestId !== null
                ? `Request ID: ${health.requestId}${health.checkedAt !== null ? ` · checked ${health.checkedAt}` : ""} (click to re-ping)`
                : "Click to re-ping /api/health"
            }
            onClick={() => void checkHealth()}
          >
            <span className={`health-dot${health.status === "error" ? " err" : ""}`} />
            <span>
              {health.status === "loading"
                ? "api: checking..."
                : health.status === "ok"
                  ? "api: ok"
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

          {me === null ? (
            <div className="auth-control">
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => setAuthMenuOpen((prev) => !prev)}
              >
                Sign in
              </button>
              {authMenuOpen && (
                <div className="auth-popover" role="menu">
                  {providers.length === 0 ? (
                    <span className="starter-meta">No OAuth providers configured.</span>
                  ) : (
                    providers.map((prov) => (
                      <a
                        key={prov.id}
                        className="btn btn-sm"
                        href={`/auth/${prov.id}/login`}
                      >
                        Continue with {prov.displayName}
                      </a>
                    ))
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="auth-control">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setAuthMenuOpen((prev) => !prev)}
              >
                {me.user.displayName} ({me.effectiveRole})
              </button>
              {authMenuOpen && (
                <div className="auth-popover" role="menu">
                  {me.actualRole === "admin" && me.previewRole === null && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        setAuthMenuOpen(false);
                        void handleToggleViewAs("enter");
                      }}
                    >
                      View as User
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void handleLogout()}
                  >
                    Sign out
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </header>

      <main className={`main-container${route === "workspace" ? " workspace-wide" : ""}`}>
        {route === "overview" && (
          <BlueprintLanding
            starters={starters}
            signedIn={me !== null}
            recentPaths={recentPaths}
            onStartCustomPath={handleStartCustomPath}
            onOpenRecentPath={handleOpenRecentPath}
            onOpenStarter={handleOpenStarter}
            onSignInClick={() => setAuthMenuOpen(true)}
          />
        )}
        {route === "workspace" && activeBundle !== null && (
          <WorkspaceView
            starters={starters}
            activeBundle={activeBundle}
            onSelectBundle={setActiveBundle}
            signedIn={me !== null}
            initialThreadId={launchThreadId}
            pendingTopic={pendingTopic}
            onSignInClick={() => setAuthMenuOpen(true)}
            onClearLaunchState={() => {
              setPendingTopic(null);
              setLaunchThreadId(null);
            }}
          />
        )}
        {route === "workspace" && activeBundle === null && (
          <p className="starter-meta">Loading starter bundles...</p>
        )}
        {route === "diff" && <SplitDiffDemo />}
        {route === "settings" && me !== null && (
          <SettingsView userAuditLogEnabled={me.features?.userAuditLogEnabled !== false} />
        )}
        {route === "admin" && me?.effectiveRole === "admin" && <AdminConsole />}
        {route === "privacy" && <LegalPages kind="privacy" />}
        {route === "terms" && <LegalPages kind="terms" />}
      </main>

      <footer className="footer">
        <span>PrismOar · MIT License · Interactive skill-learning workspace</span>
        <span>
          <a href="/llms.md">llms.md</a> · <a href="/robots.txt">robots.txt</a> ·{" "}
          <a href="/api/health">/api/health</a>
        </span>
      </footer>

      <CircuitMiniGame />
    </div>
  );
}
