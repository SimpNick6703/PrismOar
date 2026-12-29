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
import { AppFooter } from "./app/AppFooter.js";
import { AppHeader, ROUTE_META, type RouteMetaEntry } from "./app/AppHeader.js";
import { RouteErrorBoundary } from "./app/RouteErrorBoundary.js";
import { isStaticLegalRoute, useAppSession } from "./app/useAppSession.js";
import { loadWorkspaceViewModule, useWorkspaceLaunch } from "./app/useWorkspaceLaunch.js";
import { BlueprintLanding } from "./components/BlueprintLanding.js";
import { CircuitMiniGame } from "./components/CircuitMiniGame.js";
import { useRouteFocus } from "./focus-management.js";
import {
  applyRouteDocumentMetadata,
  isUnmodifiedPrimaryClick,
  pathToRoute,
  routeToPath,
  type RouteTab,
} from "./routes.js";

export { isStaticLegalRoute, ROUTE_META, type RouteMetaEntry, type RouteTab };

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
  const mainRef = useRef<HTMLElement>(null);
  const routeRef = useRef<RouteTab>(route);
  routeRef.current = route;
  const signedInRef = useRef<boolean>(false);
  const cancelPrefetchRef = useRef<() => void>(() => {});
  const ensurePrefetchRef = useRef<() => void>(() => {});

  const handleSessionCleared = useCallback((): void => {
    cancelPrefetchRef.current();
  }, []);

  const handleInitialWorkspaceAuth = useCallback((): void => {
    ensurePrefetchRef.current();
  }, []);

  const navigate = useCallback((next: RouteTab): void => {
    if (next === "workspace" && routeRef.current !== "workspace" && signedInRef.current) {
      ensurePrefetchRef.current();
    }
    setRoute(next);
    const nextPath = routeToPath(next);
    if (window.location.pathname !== nextPath) {
      window.history.pushState(null, "", nextPath);
    }
  }, []);

  const session = useAppSession({
    route,
    onSessionCleared: handleSessionCleared,
    onInitialWorkspaceAuth: handleInitialWorkspaceAuth,
  });
  signedInRef.current = session.me !== null;

  const launch = useWorkspaceLaunch({
    route,
    signedIn: session.me !== null,
    workspaceThreadsLoaded: session.workspaceThreadsLoaded,
    navigate,
  });
  cancelPrefetchRef.current = launch.cancelWorkspacePrefetch;
  ensurePrefetchRef.current = launch.ensureWorkspacePrefetch;

  useEffect(() => {
    const onPopState = (): void => {
      const next = pathToRoute(window.location.pathname);
      if (next === "workspace" && routeRef.current !== "workspace" && signedInRef.current) {
        ensurePrefetchRef.current();
      }
      setRoute(next);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  useEffect(() => {
    applyRouteDocumentMetadata<HTMLElement>(document, {
      title: getDocumentTitle(route, session.me),
      route,
    });
  }, [route, session.me]);

  useRouteFocus(route, mainRef);

  const handleNavClick = useCallback(
    (event: MouseEvent<HTMLAnchorElement>, next: RouteTab): void => {
      if (!isUnmodifiedPrimaryClick(event)) {
        return;
      }
      event.preventDefault();
      navigate(next);
    },
    [navigate],
  );

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>

      <AppHeader
        route={route}
        theme={theme}
        health={session.health}
        me={session.me}
        providers={session.providers}
        authMenuOpen={session.authMenuOpen}
        authReturnFocusRef={session.authReturnFocusRef}
        onNavClick={handleNavClick}
        onCheckHealth={() => void session.checkHealth()}
        onToggleTheme={() => setTheme((prev) => (prev === "dark" ? "light" : "dark"))}
        onAuthMenuOpenChange={session.handleAuthMenuOpenChange}
        onToggleViewAs={(nextAction) => void session.handleToggleViewAs(nextAction)}
        onLogout={() => void session.handleLogout()}
      />

      <main
        ref={mainRef}
        id="main-content"
        tabIndex={-1}
        className={`main-container${route === "workspace" ? " workspace-wide" : ""}`}
      >
        {route === "overview" && (
          <div className="overview-stage">
            <BlueprintLanding
              starters={launch.starters}
              signedIn={session.me !== null}
              recentPaths={session.recentPaths}
              onStartCustomPath={launch.handleStartCustomPath}
              onOpenRecentPath={launch.handleOpenRecentPath}
              onOpenStarter={launch.handleOpenStarter}
              onSignInClick={session.handleExternalSignInClick}
            />
            <section className="overview-duel-rail" aria-label="Optional mini-game">
              <CircuitMiniGame defaultOpenOnDesktop />
            </section>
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
                  starters={launch.starters}
                  activeBundle={launch.activeBundle}
                  onSelectBundle={launch.setActiveBundle}
                  signedIn={session.me !== null}
                  initialThreadId={launch.launchThreadId}
                  pendingTopic={launch.pendingTopic}
                  onSignInClick={session.handleExternalSignInClick}
                  onClearLaunchState={launch.handleClearLaunchState}
                  initialThreads={
                    session.workspaceThreadsLoaded ? session.workspaceThreads : session.recentPaths
                  }
                  threadsLoaded={session.workspaceThreadsLoaded}
                  onThreadsLoaded={session.handleWorkspaceThreadsLoaded}
                  startersLoading={launch.startersLoading}
                  starterError={launch.starterError}
                  onRetryStarters={() => void launch.loadStarters()}
                  workspacePrefetch={launch.workspacePrefetch}
                />
              )}
              {route === "diff" && <SplitDiffDemo />}
              {route === "settings" && session.me !== null && (
                <SettingsView
                  userAuditLogEnabled={session.me.features?.userAuditLogEnabled !== false}
                />
              )}
              {route === "settings" && session.me === null && (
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
              {route === "admin" && session.me?.effectiveRole === "admin" && (
                <AdminConsole
                  providers={session.providers}
                  onOpenDiffViewer={() => navigate("diff")}
                />
              )}
              {route === "admin" && session.me?.effectiveRole !== "admin" && (
                <section className="legal-card">
                  <h1>Admin access required</h1>
                  <p>
                    {session.me?.previewRole === "user"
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

      <AppFooter
        health={session.health}
        onNavClick={handleNavClick}
        onCheckHealth={() => void session.checkHealth()}
      />
    </div>
  );
}
