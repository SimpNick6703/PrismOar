import type { MouseEvent, ReactElement } from "react";
import { AuthPopover, type AuthProviderInfo } from "../components/AuthPopover.js";
import { routeToPath, type RouteTab } from "../routes.js";
import type { HealthState, MePayload } from "./parsers.js";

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

interface AppHeaderProps {
  readonly route: RouteTab;
  readonly theme: "dark" | "light";
  readonly health: HealthState;
  readonly me: MePayload | null;
  readonly providers: readonly AuthProviderInfo[];
  readonly authMenuOpen: boolean;
  readonly onNavClick: (event: MouseEvent<HTMLAnchorElement>, next: RouteTab) => void;
  readonly onCheckHealth: () => void;
  readonly onToggleTheme: () => void;
  readonly onAuthMenuOpenChange: (nextOpen: boolean) => void;
  readonly onToggleViewAs: (nextAction: "enter" | "exit") => void;
  readonly onLogout: () => void;
}

/**
 * Sticky application header stack with View-As ribbon, semantic nav links,
 * health status pill, theme toggle, and accessible AuthPopover.
 */
export function AppHeader({
  route,
  theme,
  health,
  me,
  providers,
  authMenuOpen,
  onNavClick,
  onCheckHealth,
  onToggleTheme,
  onAuthMenuOpenChange,
  onToggleViewAs,
  onLogout,
}: AppHeaderProps): ReactElement {
  return (
    <div className="app-header-stack">
      {me?.previewRole === "user" && (
        <div className="view-as-ribbon" role="status" aria-live="polite">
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
          onClick={(event) => onNavClick(event, "overview")}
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
              onClick={(event) => onNavClick(event, id)}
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
            onClick={onCheckHealth}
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
            onClick={onToggleTheme}
          >
            {theme === "dark" ? "Soft Light" : "Low-Glare Dark"}
          </button>

          <AuthPopover
            open={authMenuOpen}
            onOpenChange={onAuthMenuOpenChange}
            me={me}
            providers={providers}
            onToggleViewAs={onToggleViewAs}
            onLogout={onLogout}
          />
        </div>
      </header>
    </div>
  );
}
