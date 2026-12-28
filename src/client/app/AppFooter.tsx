import type { MouseEvent, ReactElement } from "react";
import type { RouteTab } from "../routes.js";
import type { HealthState } from "./parsers.js";

export interface AppFooterProps {
  readonly health: HealthState;
  readonly onNavClick: (event: MouseEvent<HTMLAnchorElement>, next: RouteTab) => void;
  readonly onCheckHealth: () => void;
}

/**
 * Application footer with legal/public discovery links and live /api/health pill.
 */
export function AppFooter({
  health,
  onNavClick,
  onCheckHealth,
}: AppFooterProps): ReactElement {
  return (
    <footer className="footer">
      <span className="footer-copy">
        PrismOar · MIT License · Interactive skill-learning workspace
      </span>
      <div className="footer-meta-row">
        <nav className="footer-links" aria-label="Footer navigation">
          <a href="/privacy" onClick={(event) => onNavClick(event, "privacy")}>
            Privacy
          </a>
          <span aria-hidden="true">·</span>
          <a href="/terms" onClick={(event) => onNavClick(event, "terms")}>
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
        </nav>
      </div>
    </footer>
  );
}
