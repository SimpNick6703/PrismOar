import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ErrorInfo,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import type { ApiEnvelope } from "../shared/api-envelope.js";
import type { CartridgeBundle } from "../shared/cartridge-schema.js";
import { formatLocalTime } from "../shared/format-time.js";
import { BlueprintLanding, type RecentPathSummary } from "./components/BlueprintLanding.js";
import { AuthPopover, type AuthProviderInfo } from "./components/AuthPopover.js";
import { CircuitMiniGame } from "./components/CircuitMiniGame.js";
import { readCookie } from "./api.js";
import {
  isUnmodifiedPrimaryClick,
  pathToRoute,
  routeToPath,
  type RouteTab,
} from "./routes.js";

export type { RouteTab };

const AdminConsole = lazy(() =>
  import("./components/AdminConsole.js").then((mod) => ({ default: mod.AdminConsole })),
);
const LegalPages = lazy(() =>
  import("./components/LegalPages.js").then((mod) => ({ default: mod.LegalPages })),
);
const SettingsView = lazy(() =>
  import("./components/SettingsView.js").then((mod) => ({ default: mod.SettingsView })),
);
const SplitDiffDemo = lazy(() =>
  import("./components/SplitDiffDemo.js").then((mod) => ({ default: mod.SplitDiffDemo })),
);
const WorkspaceView = lazy(() =>
  import("./components/WorkspaceView.js").then((mod) => ({ default: mod.WorkspaceView })),
);

export interface RouteMetaEntry {
  readonly title: string;
  readonly navLabel: string;
}

export const ROUTE_META: Readonly<Record<RouteTab, RouteMetaEntry>> = {
  overview: { title: "Overview - PrismOar", navLabel: "Overview" },
  workspace: { title: "Workspace - PrismOar", navLabel: "Workspace" },
  diff: { title: "Diff Viewer - PrismOar", navLabel: "Diff Viewer" },
  settings: { title: "Settings - PrismOar", navLabel: "Settings" },
  admin: { title: "Admin Console - PrismOar", navLabel: "Admin" },
  privacy: { title: "Privacy Policy - PrismOar", navLabel: "Privacy" },
  terms: { title: "Terms of Service - PrismOar", navLabel: "Terms" },
};

/**
 * Resolves the document title for the active route and auth state (WCAG 2.2 SC 2.4.2).
 */
export function getDocumentTitle(
  route: RouteTab,
  me: { readonly effectiveRole: "admin" | "user" } | null,
): string {
  if (route === "settings" && me === null) {
    return "Sign In Required - PrismOar";
  }
  if (route === "admin" && me?.effectiveRole !== "admin") {
    return "Admin Access Required - PrismOar";
  }
  return ROUTE_META[route].title;
}

interface HealthState {
  readonly status: "idle" | "loading" | "ok" | "error";
  readonly requestId: string | null;
  readonly checkedAt: string | null;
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

/**
 * Returns true for static legal routes served with zero Worker CPU.
 */
export function isStaticLegalRoute(route: RouteTab): boolean {
  return route === "privacy" || route === "terms";
}

function initialRoute(): RouteTab {
  if (typeof window === "undefined") {
    return "overview";
  }
  return pathToRoute(window.location.pathname);
}

interface RouteErrorBoundaryProps {
  readonly resetKey: string;
  readonly children: ReactNode;
}

interface RouteErrorBoundaryState {
  readonly hasError: boolean;
}

class RouteErrorBoundary extends Component<RouteErrorBoundaryProps, RouteErrorBoundaryState> {
  public override state: RouteErrorBoundaryState = { hasError: false };

  public static getDerivedStateFromError(): RouteErrorBoundaryState {
    return { hasError: true };
  }

  public override componentDidUpdate(prevProps: RouteErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false });
    }
  }

  public override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Handled gracefully by fallback UI.
  }

  public override render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div className="panel" role="alert">
          <div className="panel-body">
            <p className="starter-meta">
              Could not load this view. A new deployment may be available or the network request failed.
            </p>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => this.setState({ hasError: false })}
            >
              Retry
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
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
  const [threadsLoaded, setThreadsLoaded] = useState(false);
  const [pendingTopic, setPendingTopic] = useState<string | null>(null);
  const [launchThreadId, setLaunchThreadId] = useState<string | null>(null);
  const [providers, setProviders] = useState<readonly AuthProviderInfo[]>([]);
  const [me, setMe] = useState<MePayload | null>(null);
  const [authMenuOpen, setAuthMenuOpen] = useState(false);
  const [health, setHealth] = useState<HealthState>(() => ({
    status: isStaticLegalRoute(initialRoute()) ? "idle" : "loading",
    requestId: null,
    checkedAt: null,
  }));

  const shellInitializedRef = useRef(false);
  const providersLoadedRef = useRef(false);
  const startersRequestedRef = useRef(false);
  const recentThreadsRequestedRef = useRef(false);
  const pendingModeRef = useRef<CartridgeBundle["mode"] | null>(null);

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
    document.title = getDocumentTitle(route, me);
  }, [route, me]);

  const checkHealth = useCallback(async (): Promise<void> => {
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
  }, []);

  const refreshMe = useCallback(async (): Promise<MePayload | null> => {
    try {
      const meRes = await fetch("/api/me");
      if (meRes.ok) {
        const meEnv = (await meRes.json()) as ApiEnvelope<MePayload>;
        const activeMe = meEnv.success ? meEnv.data : null;
        setMe(activeMe);
        if (activeMe === null) {
          setRecentPaths([]);
          setThreadsLoaded(false);
          recentThreadsRequestedRef.current = false;
        }
        return activeMe;
      }
      setMe(null);
      setRecentPaths([]);
      setThreadsLoaded(false);
      recentThreadsRequestedRef.current = false;
      return null;
    } catch {
      setMe(null);
      return null;
    }
  }, []);

  const loadAuth = useCallback(async (): Promise<void> => {
    try {
      const shouldFetchProviders = !providersLoadedRef.current;
      const [provRes, activeMe] = await Promise.all([
        shouldFetchProviders ? fetch("/auth/providers") : Promise.resolve(null),
        refreshMe(),
      ]);
      if (provRes !== null && provRes.ok) {
        const provEnv = (await provRes.json()) as ApiEnvelope<readonly AuthProviderInfo[]>;
        if (provEnv.success && provEnv.data !== null) {
          setProviders(provEnv.data);
          providersLoadedRef.current = true;
        }
      }
      if (activeMe === null) {
        setRecentPaths([]);
        setThreadsLoaded(false);
      }
    } catch {
      setMe(null);
    }
  }, [refreshMe]);

  // Lazily initialize health and auth only on non-static routes.
  useEffect(() => {
    if (isStaticLegalRoute(route) || shellInitializedRef.current) {
      return;
    }
    shellInitializedRef.current = true;
    void checkHealth();
    void loadAuth();
  }, [route, checkHealth, loadAuth]);

  // Fetch recent thread summaries only when signed in on the overview route.
  useEffect(() => {
    if (route !== "overview" || me === null || threadsLoaded || recentThreadsRequestedRef.current) {
      return;
    }
    recentThreadsRequestedRef.current = true;
    let active = true;
    async function loadRecentPaths(): Promise<void> {
      try {
        const thrRes = await fetch("/api/threads?limit=6");
        if (active && thrRes.ok) {
          const thrEnv = (await thrRes.json()) as ApiEnvelope<readonly RecentPathSummary[]>;
          if (thrEnv.success && thrEnv.data !== null) {
            setRecentPaths(thrEnv.data);
            setThreadsLoaded(true);
            return;
          }
        }
      } catch {
        // Leave recent paths empty if offline.
      }
      if (active) {
        recentThreadsRequestedRef.current = false;
      }
    }
    void loadRecentPaths();
    return () => {
      active = false;
    };
  }, [route, me, threadsLoaded]);

  // Lazily load starter cartridge bundles only when entering the workspace route.
  useEffect(() => {
    if (route !== "workspace" || startersRequestedRef.current) {
      return;
    }
    startersRequestedRef.current = true;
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
          const desiredMode = pendingModeRef.current;
          pendingModeRef.current = null;
          setActiveBundle((prev) => {
            if (prev !== null) {
              return prev;
            }
            if (desiredMode !== null) {
              return responses.find((s) => s.mode === desiredMode) ?? responses[0] ?? null;
            }
            return responses[0] ?? null;
          });
        }
      } catch {
        if (active) {
          startersRequestedRef.current = false;
        }
      }
    }
    void loadStarters();
    return () => {
      active = false;
    };
  }, [route]);

  async function handleLogout(): Promise<void> {
    const csrf = readCookie("__Host-csrf");
    await fetch("/auth/logout", {
      method: "POST",
      headers: { "X-CSRF-Token": csrf },
    });
    setMe(null);
    setRecentPaths([]);
    setThreadsLoaded(false);
    recentThreadsRequestedRef.current = false;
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
      await refreshMe();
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

  function handleStartCustomPath(topic: string, mode: CartridgeBundle["mode"]): void {
    const match = starters.find((s) => s.mode === mode) ?? starters[0] ?? null;
    if (match !== null) {
      setActiveBundle(match);
      pendingModeRef.current = null;
    } else {
      pendingModeRef.current = mode;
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

  const handleWorkspaceThreadsLoaded = useCallback((loaded: readonly RecentPathSummary[]): void => {
    setRecentPaths(loaded.slice(0, 6));
    setThreadsLoaded(true);
    recentThreadsRequestedRef.current = true;
  }, []);

  const handleClearLaunchState = useCallback((): void => {
    setPendingTopic(null);
    setLaunchThreadId(null);
  }, []);

  const handleAuthMenuOpenChange = useCallback(
    (nextOpen: boolean): void => {
      setAuthMenuOpen(nextOpen);
      if (nextOpen && !providersLoadedRef.current) {
        void loadAuth();
      }
    },
    [loadAuth],
  );

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>

      <div className="app-header-stack">
        {me?.previewRole === "user" && (
          <div className="view-as-ribbon" role="status" aria-live="polite">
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
              "overview",
              "workspace",
              "diff",
              ...(me !== null ? (["settings"] as const) : []),
              ...(me?.effectiveRole === "admin" ? (["admin"] as const) : []),
              "privacy",
              "terms",
            ] as const
          ).map((id) => (
            <a
              key={id}
              href={routeToPath(id)}
              className={`nav-btn${route === id ? " active" : ""}`}
              aria-current={route === id ? "page" : undefined}
              onClick={(event) => handleNavClick(event, id)}
            >
              {ROUTE_META[id].navLabel}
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
              {health.status === "idle"
                ? "api: check"
                : health.status === "loading"
                  ? "api: checking..."
                  : health.status === "ok"
                    ? "api: ok"
                    : "api: error"}
            </span>
          </button>
          <span className="sr-only" role="status" aria-live="polite">
            {health.status === "idle" || health.status === "loading"
              ? ""
              : health.status === "ok"
                ? "API health check ok."
                : "API health check error."}
          </span>

          <button
            type="button"
            className="btn btn-sm"
            aria-pressed={theme === "light"}
            onClick={() => setTheme((prev) => (prev === "dark" ? "light" : "dark"))}
          >
            {theme === "dark" ? "Soft Light" : "Low-Glare Dark"}
          </button>

          <AuthPopover
            open={authMenuOpen}
            onOpenChange={handleAuthMenuOpenChange}
            me={me}
            providers={providers}
            onToggleViewAs={(nextAction) => void handleToggleViewAs(nextAction)}
            onLogout={() => void handleLogout()}
          />
        </div>
      </header>
      </div>

      <main
        id="main-content"
        tabIndex={-1}
        className={`main-container${route === "workspace" ? " workspace-wide" : ""}`}
      >
        {route === "overview" && (
          <BlueprintLanding
            signedIn={me !== null}
            recentPaths={recentPaths}
            onStartCustomPath={handleStartCustomPath}
            onOpenRecentPath={handleOpenRecentPath}
            onOpenDiff={() => navigate("diff")}
          />
        )}
        {route !== "overview" && (
          <RouteErrorBoundary resetKey={route}>
            <Suspense
              fallback={
                <p className="starter-meta" role="status" aria-live="polite">
                  Loading view...
                </p>
              }
            >
              {route === "workspace" && activeBundle !== null && (
                <WorkspaceView
                  starters={starters}
                  activeBundle={activeBundle}
                  onSelectBundle={setActiveBundle}
                  signedIn={me !== null}
                  initialThreadId={launchThreadId}
                  pendingTopic={pendingTopic}
                  onClearLaunchState={handleClearLaunchState}
                  initialThreads={recentPaths}
                  threadsLoaded={threadsLoaded}
                  onThreadsLoaded={handleWorkspaceThreadsLoaded}
                />
              )}
              {route === "workspace" && activeBundle === null && (
                <section className="legal-card">
                  <h1>Workspace</h1>
                  <p className="starter-meta" role="status" aria-live="polite">
                    Loading starter bundles...
                  </p>
                </section>
              )}
              {route === "diff" && <SplitDiffDemo />}
              {route === "settings" && me !== null && (
                <SettingsView userAuditLogEnabled={me.features?.userAuditLogEnabled !== false} />
              )}
              {route === "settings" && me === null && (
                <section className="legal-card">
                  <h1>Sign in required</h1>
                  <p>
                    Sign in with a configured OAuth provider to manage settings, credits, and BYOK
                    keys.
                  </p>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => navigate("overview")}
                  >
                    Return to Overview
                  </button>
                </section>
              )}
              {route === "admin" && me?.effectiveRole === "admin" && <AdminConsole />}
              {route === "admin" && me?.effectiveRole !== "admin" && (
                <section className="legal-card">
                  <h1>Admin access required</h1>
                  <p>
                    {me?.previewRole === "user"
                      ? "Exit View as User mode to access the Admin Console."
                      : "Sign in with an administrator account to access the Admin Console."}
                  </p>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => navigate("overview")}
                  >
                    Return to Overview
                  </button>
                </section>
              )}
              {route === "privacy" && <LegalPages kind="privacy" />}
              {route === "terms" && <LegalPages kind="terms" />}
            </Suspense>
          </RouteErrorBoundary>
        )}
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
