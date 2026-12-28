import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactElement,
} from "react";
import type { CartridgeBundle } from "../shared/cartridge-schema.js";
import { formatLocalTime } from "../shared/format-time.js";
import { apiFetch, readCookie } from "./api.js";
import { AppHeader, ROUTE_META, type RouteMetaEntry } from "./app/AppHeader.js";
import {
  parseAuthProviders,
  parseHealthPayload,
  parseMePayload,
  parseRecentPaths,
  type HealthState,
  type MePayload,
} from "./app/parsers.js";
import { RouteErrorBoundary } from "./app/RouteErrorBoundary.js";
import type { AuthProviderInfo } from "./components/AuthPopover.js";
import { BlueprintLanding, type RecentPathSummary } from "./components/BlueprintLanding.js";
import { CircuitMiniGame } from "./components/CircuitMiniGame.js";
import {
  createWorkspacePrefetch,
  type WorkspacePrefetch,
} from "./components/workspace/workspace-prefetch.js";
import {
  isUnmodifiedPrimaryClick,
  pathToRoute,
  routeToPath,
  type RouteTab,
} from "./routes.js";
import { captureActiveInvokerElement } from "./focus-management.js";
import { fetchStarterBundles, formatStarterLoadError } from "./starters.js";

export { ROUTE_META, type RouteMetaEntry, type RouteTab };

let workspaceChunkPromise: Promise<typeof import("./components/WorkspaceView.js")> | null = null;

function loadWorkspaceViewModule(): Promise<typeof import("./components/WorkspaceView.js")> {
  if (workspaceChunkPromise === null) {
    workspaceChunkPromise = import("./components/WorkspaceView.js");
  }
  return workspaceChunkPromise;
}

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
  loadWorkspaceViewModule().then((mod) => ({ default: mod.WorkspaceView })),
);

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

/**
 * Root PrismOar application shell with low-glare blueprint theme toggle,
 * dynamic OAuth sign-in, server-enforced View As User ribbon, client-side
 * navigation, live /api/health probe, and corner mini-game.
 */
export function App(): ReactElement {
  const [route, setRoute] = useState<RouteTab>(initialRoute);
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [starters, setStarters] = useState<readonly CartridgeBundle[]>([]);
  const [activeBundle, setActiveBundle] = useState<CartridgeBundle | null>(null);
  const [startersLoading, setStartersLoading] = useState<boolean>(true);
  const [starterError, setStarterError] = useState<string | null>(null);
  const starterLoadSeqRef = useRef<number>(0);
  const [recentPaths, setRecentPaths] = useState<readonly RecentPathSummary[]>([]);
  const [threadsLoaded, setThreadsLoaded] = useState(false);
  const [pendingTopic, setPendingTopic] = useState<string | null>(null);
  const [launchThreadId, setLaunchThreadId] = useState<string | null>(null);
  const [workspacePrefetch, setWorkspacePrefetch] = useState<WorkspacePrefetch | null>(null);
  const workspacePrefetchRef = useRef<WorkspacePrefetch | null>(null);
  const [providers, setProviders] = useState<readonly AuthProviderInfo[]>([]);
  const [me, setMe] = useState<MePayload | null>(null);
  const [authMenuOpen, setAuthMenuOpen] = useState(false);
  const authReturnFocusRef = useRef<HTMLElement | null>(null);
  const [health, setHealth] = useState<HealthState>(() => ({
    status: isStaticLegalRoute(initialRoute()) ? "idle" : "loading",
    requestId: null,
    checkedAt: null,
  }));

  const shellInitializedRef = useRef(false);
  const providersLoadedRef = useRef(false);
  const startersRequestedRef = useRef(false);
  const recentThreadsRequestedRef = useRef(false);
  const pendingStarterIdRef = useRef<string | null>(null);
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
      const res = await apiFetch("/api/health", parseHealthPayload);
      if (res.envelope !== null) {
        setHealth({
          status: res.ok ? "ok" : "error",
          requestId: res.envelope.requestId,
          checkedAt: formatLocalTime(res.envelope.timestamp),
        });
      } else {
        setHealth({
          status: "error",
          requestId: null,
          checkedAt: formatLocalTime(Date.now()),
        });
      }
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
      const meRes = await apiFetch("/api/me", parseMePayload);
      if (meRes.ok && meRes.envelope?.data !== null && meRes.envelope?.data !== undefined) {
        const activeMe = meRes.envelope.data;
        setMe(activeMe);
        return activeMe;
      }
      setMe(null);
      setRecentPaths([]);
      setThreadsLoaded(false);
      recentThreadsRequestedRef.current = false;
      workspacePrefetchRef.current?.cancel();
      workspacePrefetchRef.current = null;
      setWorkspacePrefetch(null);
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
        shouldFetchProviders
          ? apiFetch("/auth/providers", parseAuthProviders)
          : Promise.resolve(null),
        refreshMe(),
      ]);
      if (
        provRes !== null &&
        provRes.ok &&
        provRes.envelope?.data !== null &&
        provRes.envelope?.data !== undefined
      ) {
        setProviders(provRes.envelope.data);
        providersLoadedRef.current = true;
      }
      if (activeMe === null) {
        setRecentPaths([]);
        setThreadsLoaded(false);
      }
    } catch {
      setMe(null);
    }
  }, [refreshMe]);

  useEffect(() => {
    if (isStaticLegalRoute(route) || shellInitializedRef.current) {
      return;
    }
    shellInitializedRef.current = true;
    void checkHealth();
    void loadAuth();
  }, [route, checkHealth, loadAuth]);

  useEffect(() => {
    if (route !== "overview" || me === null || threadsLoaded || recentThreadsRequestedRef.current) {
      return;
    }
    recentThreadsRequestedRef.current = true;
    let active = true;
    async function loadRecentPaths(): Promise<void> {
      try {
        const thrRes = await apiFetch("/api/threads?limit=8", parseRecentPaths);
        if (
          active &&
          thrRes.ok &&
          thrRes.envelope?.data !== null &&
          thrRes.envelope?.data !== undefined
        ) {
          setRecentPaths(thrRes.envelope.data);
          setThreadsLoaded(true);
          return;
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

  const loadStarters = useCallback(async (): Promise<void> => {
    const seq = ++starterLoadSeqRef.current;
    setStartersLoading(true);
    setStarterError(null);
    try {
      const responses = await fetchStarterBundles();
      if (seq !== starterLoadSeqRef.current) {
        return;
      }
      if (responses.length === 0) {
        setStarterError("No starter bundles available.");
        setStartersLoading(false);
        startersRequestedRef.current = false;
        return;
      }
      setStarters(responses);
      const desiredStarterId = pendingStarterIdRef.current;
      pendingStarterIdRef.current = null;
      const desiredMode = pendingModeRef.current;
      pendingModeRef.current = null;
      setActiveBundle((prev) => {
        if (desiredStarterId !== null) {
          return responses.find((s) => s.id === desiredStarterId) ?? responses[0] ?? null;
        }
        if (prev !== null) {
          return prev;
        }
        if (desiredMode !== null) {
          return responses.find((s) => s.mode === desiredMode) ?? responses[0] ?? null;
        }
        return responses[0] ?? null;
      });
      setStartersLoading(false);
    } catch (err: unknown) {
      if (seq !== starterLoadSeqRef.current) {
        return;
      }
      setStarterError(formatStarterLoadError(err));
      setStartersLoading(false);
      startersRequestedRef.current = false;
    }
  }, []);

  const beginWorkspacePrefetch = useCallback(
    (isSignedIn: boolean, threadId: string | null): void => {
      void loadWorkspaceViewModule();
      if (!startersRequestedRef.current) {
        startersRequestedRef.current = true;
        void loadStarters();
      }
      if (isSignedIn) {
        workspacePrefetchRef.current?.cancel();
        const nextPrefetch = createWorkspacePrefetch({
          includeThreads: !threadsLoaded,
          threadId,
        });
        workspacePrefetchRef.current = nextPrefetch;
        setWorkspacePrefetch(nextPrefetch);
      }
    },
    [loadStarters, threadsLoaded],
  );

  useEffect(() => {
    if (route !== "workspace") {
      if (workspacePrefetchRef.current !== null) {
        workspacePrefetchRef.current.cancel();
        workspacePrefetchRef.current = null;
        setWorkspacePrefetch(null);
      }
      return;
    }
    void loadWorkspaceViewModule();
    if (!startersRequestedRef.current) {
      startersRequestedRef.current = true;
      void loadStarters();
    }
    if (me !== null && workspacePrefetchRef.current === null) {
      const nextPrefetch = createWorkspacePrefetch({
        includeThreads: !threadsLoaded,
        threadId: launchThreadId,
      });
      workspacePrefetchRef.current = nextPrefetch;
      setWorkspacePrefetch(nextPrefetch);
    }
  }, [route, me, threadsLoaded, launchThreadId, loadStarters]);

  async function handleLogout(): Promise<void> {
    const csrf = readCookie("__Host-csrf");
    await fetch("/auth/logout", {
      method: "POST",
      headers: { "X-CSRF-Token": csrf },
    });
    workspacePrefetchRef.current?.cancel();
    workspacePrefetchRef.current = null;
    setWorkspacePrefetch(null);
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

  const navigate = useCallback((next: RouteTab): void => {
    setRoute(next);
    const nextPath = routeToPath(next);
    if (window.location.pathname !== nextPath) {
      window.history.pushState(null, "", nextPath);
    }
  }, []);

  function handleNavClick(event: MouseEvent<HTMLAnchorElement>, next: RouteTab): void {
    if (!isUnmodifiedPrimaryClick(event)) {
      return;
    }
    event.preventDefault();
    navigate(next);
  }

  function handleStartCustomPath(topic: string, mode: CartridgeBundle["mode"]): void {
    pendingStarterIdRef.current = null;
    const match = starters.find((s) => s.mode === mode) ?? starters[0] ?? null;
    if (match !== null) {
      setActiveBundle(match);
      pendingModeRef.current = null;
    } else {
      pendingModeRef.current = mode;
    }
    setLaunchThreadId(null);
    setPendingTopic(topic);
    beginWorkspacePrefetch(me !== null, null);
    navigate("workspace");
  }

  function handleOpenRecentPath(threadId: string): void {
    setPendingTopic(null);
    setLaunchThreadId(threadId);
    beginWorkspacePrefetch(me !== null, threadId);
    navigate("workspace");
  }

  const handleWorkspaceThreadsLoaded = useCallback((loaded: readonly RecentPathSummary[]): void => {
    setRecentPaths(loaded.slice(0, 8));
    setThreadsLoaded(true);
    recentThreadsRequestedRef.current = true;
  }, []);

  const handleOpenStarter = useCallback(
    (starterId: string): void => {
      pendingModeRef.current = null;
      const match = starters.find((s) => s.id === starterId) ?? null;
      if (match !== null) {
        pendingStarterIdRef.current = null;
        setActiveBundle(match);
      } else {
        pendingStarterIdRef.current = starterId;
        setActiveBundle(null);
      }
      setLaunchThreadId(null);
      setPendingTopic(null);
      beginWorkspacePrefetch(me !== null, null);
      navigate("workspace");
    },
    [beginWorkspacePrefetch, me, navigate, starters],
  );

  const handleClearLaunchState = useCallback((): void => {
    setPendingTopic(null);
    setLaunchThreadId(null);
  }, []);

  const handleAuthMenuOpenChange = useCallback(
    (nextOpen: boolean, invoker?: HTMLElement | null): void => {
      authReturnFocusRef.current = nextOpen ? (invoker ?? null) : null;
      setAuthMenuOpen(nextOpen);
      if (nextOpen && !providersLoadedRef.current) {
        void loadAuth();
      }
    },
    [loadAuth],
  );

  const handleExternalSignInClick = useCallback((): void => {
    handleAuthMenuOpenChange(true, captureActiveInvokerElement());
  }, [handleAuthMenuOpenChange]);

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>

      <AppHeader
        route={route}
        theme={theme}
        health={health}
        me={me}
        providers={providers}
        authMenuOpen={authMenuOpen}
        authReturnFocusRef={authReturnFocusRef}
        onNavClick={handleNavClick}
        onCheckHealth={() => void checkHealth()}
        onToggleTheme={() => setTheme((prev) => (prev === "dark" ? "light" : "dark"))}
        onAuthMenuOpenChange={handleAuthMenuOpenChange}
        onToggleViewAs={(nextAction) => void handleToggleViewAs(nextAction)}
        onLogout={() => void handleLogout()}
      />

      <main
        id="main-content"
        tabIndex={-1}
        className={`main-container${route === "workspace" ? " workspace-wide" : ""}`}
      >
        {route === "overview" && (
          <div className="overview-stage">
            <BlueprintLanding
              starters={starters}
              signedIn={me !== null}
              recentPaths={recentPaths}
              onStartCustomPath={handleStartCustomPath}
              onOpenRecentPath={handleOpenRecentPath}
              onOpenStarter={handleOpenStarter}
              onSignInClick={handleExternalSignInClick}
            />
            <aside className="overview-duel-rail" aria-label="Optional mini-game">
              <CircuitMiniGame defaultOpenOnDesktop />
            </aside>
          </div>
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
              {route === "workspace" && (
                <WorkspaceView
                  starters={starters}
                  activeBundle={activeBundle}
                  onSelectBundle={setActiveBundle}
                  signedIn={me !== null}
                  initialThreadId={launchThreadId}
                  pendingTopic={pendingTopic}
                  onSignInClick={handleExternalSignInClick}
                  onClearLaunchState={handleClearLaunchState}
                  initialThreads={recentPaths}
                  threadsLoaded={threadsLoaded}
                  onThreadsLoaded={handleWorkspaceThreadsLoaded}
                  startersLoading={startersLoading}
                  starterError={starterError}
                  onRetryStarters={() => void loadStarters()}
                  workspacePrefetch={workspacePrefetch}
                />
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
              {route === "admin" && me?.effectiveRole === "admin" && (
                <AdminConsole
                  providers={providers}
                  onOpenDiffViewer={() => navigate("diff")}
                />
              )}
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
        <span className="footer-copy">
          PrismOar · MIT License · Interactive skill-learning workspace
        </span>
        <div className="footer-meta-row">
          <nav className="footer-links" aria-label="Footer navigation">
            <a href="/privacy" onClick={(event) => handleNavClick(event, "privacy")}>
              Privacy
            </a>
            <span aria-hidden="true">·</span>
            <a href="/terms" onClick={(event) => handleNavClick(event, "terms")}>
              Terms
            </a>
            <span aria-hidden="true">·</span>
            <a href="/llms.md">llms.md</a>
            <span aria-hidden="true">·</span>
            <a href="/robots.txt">robots.txt</a>
            <span aria-hidden="true">·</span>
            <a href="/api/health">/api/health</a>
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
          </nav>
        </div>
      </footer>
    </div>
  );
}
