import type { MouseEvent, ReactElement } from "react";
import type { AuthProviderInfo, HealthState, MePayload } from "./bootstrap.js";
import { isUnmodifiedPrimaryClick, pathForRoute, type RouteTab } from "./routing.js";

export interface AppHeaderProps {
  readonly route: RouteTab;
  readonly theme: "dark" | "light";
  readonly health: HealthState;
  readonly me: MePayload | null;
  readonly providers: readonly AuthProviderInfo[];
  readonly authMenuOpen: boolean;
  readonly onNavigate: (next: RouteTab) => void;
  readonly onCheckHealth: () => void;
  readonly onToggleTheme: () => void;
  readonly onToggleAuthMenu: () => void;
  readonly onCloseAuthMenu: () => void;
  readonly onToggleViewAs: (nextAction: "enter" | "exit") => void;
  readonly onLogout: () => void;
}

/**
 * Top application bar with View-As ribbon, primary navigation tabs,
 * live /api/health probe button, theme toggle, and OAuth account menu.
 */
export function AppHeader({
  route,
  theme,
  health,
  me,
  providers,
  authMenuOpen,
  onNavigate,
  onCheckHealth,
  onToggleTheme,
  onToggleAuthMenu,
  onCloseAuthMenu,
  onToggleViewAs,
  onLogout,
}: AppHeaderProps): ReactElement {
  const navItems: ReadonlyArray<readonly [RouteTab, string]> = [
    ["overview", "Overview"],
    ["workspace", "Workspace"],
    ["diff", "Diff Viewer"],
    ...(me !== null ? ([["settings", "Settings"]] as const) : []),
    ...(me?.effectiveRole === "admin" ? ([["admin", "Admin"]] as const) : []),
    ["privacy", "Privacy"],
    ["terms", "Terms"],
  ];

  function handleNavClick(event: MouseEvent<HTMLAnchorElement>, next: RouteTab): void {
    if (!isUnmodifiedPrimaryClick(event)) {
      return;
    }
    event.preventDefault();
    onNavigate(next);
  }

  return (
    <>
      {me?.previewRole === "user" && (
        <div className="view-as-ribbon" role="status">
          <span>Viewing as User (admin routes return 403)</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => onToggleViewAs("exit")}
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
          {navItems.map(([id, label]) => (
            <a
              key={id}
              href={pathForRoute(id)}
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
            onClick={onCheckHealth}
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

          <button type="button" className="btn btn-sm" onClick={onToggleTheme}>
            {theme === "dark" ? "Soft Light" : "Low-Glare Dark"}
          </button>

          {me === null ? (
            <div className="auth-control">
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={onToggleAuthMenu}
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
                onClick={onToggleAuthMenu}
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
                        onCloseAuthMenu();
                        onToggleViewAs("enter");
                      }}
                    >
                      View as User
                    </button>
                  )}
                  <button type="button" className="btn btn-sm" onClick={onLogout}>
                    Sign out
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </header>
    </>
  );
}
