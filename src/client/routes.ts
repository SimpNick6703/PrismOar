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

export const CANONICAL_ORIGIN = "https://prismoar.simpnick6703.dpdns.org";

export interface RouteSeoMeta {
  readonly description: string;
  readonly robots: "index, follow" | "noindex, nofollow";
  readonly canonicalPath: string;
}

export const ROUTE_SEO_META: Readonly<Record<RouteTab, RouteSeoMeta>> = {
  overview: {
    description:
      "PrismOar is an interactive skill-learning workspace pairing natural conversation with calibrated decision graphs and on-demand, branchable Git document snapshots.",
    robots: "index, follow",
    canonicalPath: "/",
  },
  workspace: {
    description:
      "Interactive PrismOar learning workspace combining conversation, branching decision graphs, and Git document snapshots.",
    robots: "noindex, nofollow",
    canonicalPath: "/workspace",
  },
  diff: {
    description:
      "Split diff viewer for comparing document snapshots and branch revisions in PrismOar.",
    robots: "noindex, nofollow",
    canonicalPath: "/diff",
  },
  settings: {
    description:
      "Manage PrismOar account preferences, usage credits, and bring-your-own-key provider settings.",
    robots: "noindex, nofollow",
    canonicalPath: "/settings",
  },
  admin: {
    description:
      "Administrative console for PrismOar runtime settings, audit logs, and system health.",
    robots: "noindex, nofollow",
    canonicalPath: "/admin",
  },
  privacy: {
    description:
      "PrismOar Privacy Policy covering data handling, retention modes, Document AI, Bulbul TTS, and Cloudflare Artifacts exports.",
    robots: "index, follow",
    canonicalPath: "/privacy",
  },
  terms: {
    description:
      "PrismOar Terms of Service covering acceptable use, BYOK credentials, and exported Git bundle policies.",
    robots: "index, follow",
    canonicalPath: "/terms",
  },
};

/**
 * Returns the canonical URL for a RouteTab without trailing slashes on non-root paths.
 */
export function getCanonicalUrl(route: RouteTab, origin: string = CANONICAL_ORIGIN): string {
  const normalizedOrigin = origin.endsWith("/") ? origin.slice(0, -1) : origin;
  return `${normalizedOrigin}${ROUTE_SEO_META[route].canonicalPath}`;
}

export interface HeadElementLike {
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
}

export interface DocumentHeadLike<TElement extends HeadElementLike = HTMLElement> {
  querySelector(selector: string): HeadElementLike | null;
  appendChild(node: TElement): unknown;
}

export interface DocumentMetadataTarget<TElement extends HeadElementLike = HTMLElement> {
  title: string;
  readonly head?: DocumentHeadLike<TElement> | null | undefined;
  createElement(tagName: "meta" | "link"): TElement;
}

function upsertHeadMeta<TElement extends HeadElementLike>(
  doc: DocumentMetadataTarget<TElement>,
  name: string,
  content: string,
): void {
  if (doc.head === null || doc.head === undefined) {
    return;
  }
  const selector = `meta[name="${name}"]`;
  const existing = doc.head.querySelector(selector);
  if (existing !== null) {
    existing.setAttribute("content", content);
    return;
  }
  const created = doc.createElement("meta");
  created.setAttribute("name", name);
  created.setAttribute("content", content);
  doc.head.appendChild(created);
}

function upsertCanonicalLink<TElement extends HeadElementLike>(
  doc: DocumentMetadataTarget<TElement>,
  href: string,
): void {
  if (doc.head === null || doc.head === undefined) {
    return;
  }
  const existing = doc.head.querySelector('link[rel="canonical"]');
  if (existing !== null) {
    existing.setAttribute("href", href);
    return;
  }
  const created = doc.createElement("link");
  created.setAttribute("rel", "canonical");
  created.setAttribute("href", href);
  doc.head.appendChild(created);
}

/**
 * Synchronizes document title, meta description, canonical link, and robots
 * directives on client-side route navigation.
 */
export function applyRouteDocumentMetadata<TElement extends HeadElementLike = HTMLElement>(
  doc: DocumentMetadataTarget<TElement>,
  options: {
    readonly title: string;
    readonly route: RouteTab;
    readonly origin?: string | undefined;
  },
): void {
  const meta = ROUTE_SEO_META[options.route];
  doc.title = options.title;
  upsertHeadMeta(doc, "description", meta.description);
  upsertHeadMeta(doc, "robots", meta.robots);
  upsertCanonicalLink(doc, getCanonicalUrl(options.route, options.origin));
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
