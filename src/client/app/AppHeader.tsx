import type { MouseEvent, ReactElement, RefObject } from "react";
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
  readonly authReturnFocusRef?: RefObject<HTMLElement | null> | undefined;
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
  authReturnFocusRef,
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
              ...(me !== null ? (["settings"] as const) : []),
              ...(me?.effectiveRole === "admin" ? (["admin"] as const) : []),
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
            Soft Light theme
          </button>

          <AuthPopover
            open={authMenuOpen}
            onOpenChange={onAuthMenuOpenChange}
            me={me}
            providers={providers}
            onToggleViewAs={onToggleViewAs}
            onLogout={onLogout}
            returnFocusRef={authReturnFocusRef}
          />
        </div>
      </header>

      {health.status === "error" && (
        <div className="health-error-banner" role="alert">
          <span>
            API health check failed
            {health.requestId !== null ? ` (req: ${health.requestId.slice(0, 8)})` : ""}.
          </span>
          <button type="button" className="btn btn-sm" onClick={onCheckHealth}>
            Retry
          </button>
        </div>
      )}
    </div>
  );
}
