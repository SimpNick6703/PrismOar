export type RouteTab =
  | "overview"
  | "workspace"
  | "diff"
  | "settings"
  | "admin"
  | "privacy"
  | "terms";

/**
 * Maps a URL pathname to its corresponding client RouteTab.
 * Unknown paths fall back to "overview".
 */
export function pathToRoute(pathname: string): RouteTab {
  const normalized =
    pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  switch (normalized) {
    case "/privacy":
      return "privacy";
    case "/terms":
      return "terms";
    case "/workspace":
      return "workspace";
    case "/diff":
      return "diff";
    case "/settings":
      return "settings";
    case "/admin":
      return "admin";
    default:
      return "overview";
  }
}

/**
 * Maps a client RouteTab to its canonical URL pathname.
 */
export function routeToPath(route: RouteTab): string {
  return route === "overview" ? "/" : `/${route}`;
}

export interface ClickEventLike {
  readonly button: number;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly defaultPrevented?: boolean;
}

/**
 * Returns true only for unmodified primary-button clicks so modifier-clicks,
 * middle-clicks, and context menus retain native browser anchor behavior.
 */
export function isUnmodifiedPrimaryClick(event: ClickEventLike): boolean {
  return (
    event.defaultPrevented !== true &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}
