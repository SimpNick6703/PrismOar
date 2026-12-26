import { useEffect, useState, type ReactElement } from "react";
import type { CartridgeBundle } from "../shared/cartridge-schema.js";
import { readCookie } from "./api.js";
import { AppHeader } from "./app/AppHeader.js";
import {
  fetchAuthBootstrap,
  fetchHealthStatus,
  fetchStarterBundles,
  type AuthProviderInfo,
  type HealthState,
  type MePayload,
} from "./app/bootstrap.js";
import {
  initialRouteFromPath,
  pathForRoute,
  type RouteTab,
} from "./app/routing.js";
import { AdminConsole } from "./components/AdminConsole.js";
import { BlueprintLanding, type RecentPathSummary } from "./components/BlueprintLanding.js";
import { CircuitMiniGame } from "./components/CircuitMiniGame.js";
import { LegalPages } from "./components/LegalPages.js";
import { SettingsView } from "./components/SettingsView.js";
import { SplitDiffDemo } from "./components/SplitDiffDemo.js";
import { WorkspaceView } from "./components/WorkspaceView.js";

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
  const [route, setRoute] = useState<RouteTab>(() => initialRouteFromPath(window.location.pathname));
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
      setRoute(initialRouteFromPath(window.location.pathname));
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
        const responses = await fetchStarterBundles();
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
      const result = await fetchAuthBootstrap();
      setProviders(result.providers);
      setMe(result.me);
      setRecentPaths(result.recentPaths);
    } catch {
      setMe(null);
    }
  }

  async function checkHealth(): Promise<void> {
    setHealth((prev) => ({ ...prev, status: "loading" }));
    const next = await fetchHealthStatus();
    setHealth(next);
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
    const nextPath = pathForRoute(next);
    if (window.location.pathname !== nextPath) {
      window.history.pushState(null, "", nextPath);
    }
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
      <AppHeader
        route={route}
        theme={theme}
        health={health}
        me={me}
        providers={providers}
        authMenuOpen={authMenuOpen}
        onNavigate={navigate}
        onCheckHealth={() => void checkHealth()}
        onToggleTheme={() => setTheme((prev) => (prev === "dark" ? "light" : "dark"))}
        onToggleAuthMenu={() => setAuthMenuOpen((prev) => !prev)}
        onCloseAuthMenu={() => setAuthMenuOpen(false)}
        onToggleViewAs={(action) => void handleToggleViewAs(action)}
        onLogout={() => void handleLogout()}
      />

      <main className={`main-container${route === "workspace" ? " workspace-wide" : ""}`}>
        {route === "overview" && (
          <BlueprintLanding
            starters={starters}
            signedIn={me !== null}
            recentPaths={recentPaths}
            onStartCustomPath={handleStartCustomPath}
            onOpenRecentPath={handleOpenRecentPath}
            onOpenStarter={handleOpenStarter}
            onOpenDiff={() => navigate("diff")}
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
