import { useEffect, useRef, useState, type MouseEvent, type ReactElement } from "react";
import type { CartridgeBundle } from "../shared/cartridge-schema.js";
import { formatLocalTime } from "../shared/format-time.js";
import {
  isNullableString,
  parseArray,
  parseBoolean,
  parseFiniteNumber,
  parseLiteral,
  parseRecord,
  parseString,
} from "../shared/runtime-guards.js";
import { fetchStarterBundles, formatStarterLoadError } from "./starters.js";
import { BlueprintLanding, type RecentPathSummary } from "./components/BlueprintLanding.js";
import { AdminConsole } from "./components/AdminConsole.js";
import { CircuitMiniGame } from "./components/CircuitMiniGame.js";
import { LegalPages } from "./components/LegalPages.js";
import { SettingsView } from "./components/SettingsView.js";
import { SplitDiffDemo } from "./components/SplitDiffDemo.js";
import { WorkspaceView } from "./components/WorkspaceView.js";
import { apiFetch, readCookie } from "./api.js";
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

const parseRole = parseLiteral<"admin" | "user">("admin", "user");

function parseAuthProviderInfo(value: unknown): AuthProviderInfo | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const displayName = parseString(rec["displayName"]);
  const iconKey = parseString(rec["iconKey"]);
  if (id === null || displayName === null || iconKey === null) {
    return null;
  }
  return { id, displayName, iconKey };
}

const parseAuthProviders = parseArray(parseAuthProviderInfo);

function parseMePayload(value: unknown): MePayload | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const userRec = parseRecord(rec["user"]);
  if (userRec === null) return null;
  const id = parseString(userRec["id"]);
  const displayName = parseString(userRec["displayName"]);
  const avatarUrl = userRec["avatarUrl"];
  const actualRole = parseRole(rec["actualRole"]);
  const effectiveRole = parseRole(rec["effectiveRole"]);
  const rawPreviewRole = rec["previewRole"];
  if (
    id === null ||
    displayName === null ||
    !isNullableString(avatarUrl) ||
    actualRole === null ||
    effectiveRole === null ||
    (rawPreviewRole !== null && rawPreviewRole !== "user")
  ) {
    return null;
  }
  const base: MePayload = {
    user: { id, displayName, avatarUrl },
    actualRole,
    effectiveRole,
    previewRole: rawPreviewRole,
  };
  const rawFeatures = rec["features"];
  if (rawFeatures === undefined) {
    return base;
  }
  const featuresRec = parseRecord(rawFeatures);
  if (featuresRec === null) {
    return null;
  }
  const rawAuditEnabled = featuresRec["userAuditLogEnabled"];
  if (rawAuditEnabled === undefined) {
    return { ...base, features: {} };
  }
  const userAuditLogEnabled = parseBoolean(rawAuditEnabled);
  if (userAuditLogEnabled === null) {
    return null;
  }
  return { ...base, features: { userAuditLogEnabled } };
}

function parseRecentPathSummary(value: unknown): RecentPathSummary | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const title = parseString(rec["title"]);
  const mode = parseString(rec["mode"]);
  const lastActivityAt = parseFiniteNumber(rec["lastActivityAt"]);
  if (id === null || title === null || mode === null || lastActivityAt === null) {
    return null;
  }
  return { id, title, mode, lastActivityAt };
}

const parseRecentPaths = parseArray(parseRecentPathSummary);

function parseHealthPayload(value: unknown): { readonly status: "ok" } | null {
  const rec = parseRecord(value);
  if (rec === null || rec["status"] !== "ok") {
    return null;
  }
  return { status: "ok" };
}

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
  const [startersLoading, setStartersLoading] = useState<boolean>(true);
  const [starterError, setStarterError] = useState<string | null>(null);
  const starterLoadSeqRef = useRef<number>(0);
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

  async function loadStarters(): Promise<void> {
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
        return;
      }
      setStarters(responses);
      setActiveBundle((prev) => prev ?? responses[0] ?? null);
      setStartersLoading(false);
    } catch (err: unknown) {
      if (seq !== starterLoadSeqRef.current) {
        return;
      }
      setStarterError(formatStarterLoadError(err));
      setStartersLoading(false);
    }
  }

  useEffect(() => {
    void loadStarters();
    return () => {
      starterLoadSeqRef.current += 1;
    };
  }, []);

  async function loadAuth(): Promise<void> {
    try {
      const [provRes, meRes] = await Promise.all([
        apiFetch("/auth/providers", parseAuthProviders),
        apiFetch("/api/me", parseMePayload),
      ]);
      if (provRes.ok && provRes.envelope?.data !== null && provRes.envelope?.data !== undefined) {
        setProviders(provRes.envelope.data);
      }
      if (meRes.ok && meRes.envelope?.data !== null && meRes.envelope?.data !== undefined) {
        const activeMe = meRes.envelope.data;
        setMe(activeMe);
        const thrRes = await apiFetch("/api/threads?limit=6", parseRecentPaths);
        if (thrRes.ok && thrRes.envelope?.data !== null && thrRes.envelope?.data !== undefined) {
          setRecentPaths(thrRes.envelope.data);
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
        {route === "workspace" && activeBundle === null && starterError !== null && (
          <section className="starter-error-card" role="alert" aria-live="assertive">
            <h2>Unable to load starter bundles</h2>
            <p className="starter-error-detail">{starterError}</p>
            <div>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => void loadStarters()}
                disabled={startersLoading}
              >
                {startersLoading ? "Retrying..." : "Retry"}
              </button>
            </div>
          </section>
        )}
        {route === "workspace" && activeBundle === null && starterError === null && (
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
