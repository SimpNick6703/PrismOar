export type RouteTab =
  | "overview"
  | "workspace"
  | "diff"
  | "settings"
  | "admin"
  | "privacy"
  | "terms";

/**
 * Resolves a browser pathname to the matching PrismOar client route tab.
 *
 * Example:
 * ```ts
 * initialRouteFromPath("/workspace"); // "workspace"
 * ```
 */
export function initialRouteFromPath(pathname: string): RouteTab {
  if (pathname === "/privacy") return "privacy";
  if (pathname === "/terms") return "terms";
  if (pathname === "/workspace") return "workspace";
  if (pathname === "/diff") return "diff";
  if (pathname === "/settings") return "settings";
  if (pathname === "/admin") return "admin";
  return "overview";
}

/**
 * Returns the browser URL path for a given client route tab.
 *
 * Example:
 * ```ts
 * pathForRoute("overview"); // "/"
 * pathForRoute("workspace"); // "/workspace"
 * ```
 */
export function pathForRoute(route: RouteTab): string {
  return route === "overview" ? "/" : `/${route}`;
}
