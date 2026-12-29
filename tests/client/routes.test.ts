import { describe, expect, it } from "vitest";
import {
  applyRouteDocumentMetadata,
  CANONICAL_ORIGIN,
  getCanonicalUrl,
  isUnmodifiedPrimaryClick,
  pathToRoute,
  ROUTE_SEO_META,
  routeToPath,
  type DocumentMetadataTarget,
  type HeadElementLike,
  type RouteTab,
} from "../../src/client/routes.js";

function createFakeHeadElement(tagName: string): HeadElementLike & {
  readonly tagName: string;
  readonly attrs: Map<string, string>;
} {
  const attrs = new Map<string, string>();
  return {
    tagName: tagName.toLowerCase(),
    attrs,
    setAttribute(name: string, value: string): void {
      attrs.set(name, value);
    },
    getAttribute(name: string): string | null {
      return attrs.get(name) ?? null;
    },
  };
}

function createFakeDocument(prepopulate = false): {
  readonly doc: DocumentMetadataTarget<HeadElementLike>;
  readonly getMeta: (name: string) => string | null;
  readonly getCanonical: () => string | null;
} {
  const elements: Array<ReturnType<typeof createFakeHeadElement>> = [];

  if (prepopulate) {
    const desc = createFakeHeadElement("meta");
    desc.setAttribute("name", "description");
    desc.setAttribute("content", "Initial description");
    const robots = createFakeHeadElement("meta");
    robots.setAttribute("name", "robots");
    robots.setAttribute("content", "index, follow");
    const canonical = createFakeHeadElement("link");
    canonical.setAttribute("rel", "canonical");
    canonical.setAttribute("href", `${CANONICAL_ORIGIN}/`);
    elements.push(desc, robots, canonical);
  }

  const findBySelector = (selector: string): HeadElementLike | null => {
    const metaMatch = /^meta\[name="([^"]+)"\]$/.exec(selector);
    if (metaMatch !== null) {
      const targetName = metaMatch[1];
      return (
        elements.find(
          (el) => el.tagName === "meta" && el.getAttribute("name") === targetName,
        ) ?? null
      );
    }
    if (selector === 'link[rel="canonical"]') {
      return (
        elements.find(
          (el) => el.tagName === "link" && el.getAttribute("rel") === "canonical",
        ) ?? null
      );
    }
    return null;
  };

  const doc: DocumentMetadataTarget<HeadElementLike> = {
    title: "",
    head: {
      querySelector: findBySelector,
      appendChild(node: HeadElementLike): unknown {
        elements.push(node as ReturnType<typeof createFakeHeadElement>);
        return node;
      },
    },
    createElement(tagName: string): HeadElementLike {
      return createFakeHeadElement(tagName);
    },
  };

  return {
    doc,
    getMeta: (name: string) => findBySelector(`meta[name="${name}"]`)?.getAttribute("content") ?? null,
    getCanonical: () => findBySelector('link[rel="canonical"]')?.getAttribute("href") ?? null,
  };
}

describe("client SPA route helpers", () => {
  it("maps known pathnames (with or without trailing slash) to RouteTab and falls back to overview", () => {
    expect(pathToRoute("/")).toBe("overview");
    expect(pathToRoute("/workspace")).toBe("workspace");
    expect(pathToRoute("/workspace/")).toBe("workspace");
    expect(pathToRoute("/diff")).toBe("diff");
    expect(pathToRoute("/settings")).toBe("settings");
    expect(pathToRoute("/admin")).toBe("admin");
    expect(pathToRoute("/privacy")).toBe("privacy");
    expect(pathToRoute("/terms")).toBe("terms");
    expect(pathToRoute("/unknown/path")).toBe("overview");
  });

  it("maps every RouteTab back to its canonical path", () => {
    const cases: ReadonlyArray<readonly [RouteTab, string]> = [
      ["overview", "/"],
      ["workspace", "/workspace"],
      ["diff", "/diff"],
      ["settings", "/settings"],
      ["admin", "/admin"],
      ["privacy", "/privacy"],
      ["terms", "/terms"],
    ];
    for (const [route, expectedPath] of cases) {
      expect(routeToPath(route)).toBe(expectedPath);
      expect(pathToRoute(expectedPath)).toBe(route);
    }
  });

  it("intercepts only unmodified primary-button clicks", () => {
    const base = {
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
    };
    expect(isUnmodifiedPrimaryClick(base)).toBe(true);
    expect(isUnmodifiedPrimaryClick({ ...base, button: 1 })).toBe(false);
    expect(isUnmodifiedPrimaryClick({ ...base, metaKey: true })).toBe(false);
    expect(isUnmodifiedPrimaryClick({ ...base, ctrlKey: true })).toBe(false);
    expect(isUnmodifiedPrimaryClick({ ...base, shiftKey: true })).toBe(false);
    expect(isUnmodifiedPrimaryClick({ ...base, altKey: true })).toBe(false);
    expect(isUnmodifiedPrimaryClick({ ...base, defaultPrevented: true })).toBe(false);
  });

  it("builds canonical URLs without trailing slashes on non-root paths", () => {
    expect(getCanonicalUrl("overview")).toBe(`${CANONICAL_ORIGIN}/`);
    expect(getCanonicalUrl("privacy")).toBe(`${CANONICAL_ORIGIN}/privacy`);
    expect(getCanonicalUrl("terms")).toBe(`${CANONICAL_ORIGIN}/terms`);
    expect(getCanonicalUrl("workspace")).toBe(`${CANONICAL_ORIGIN}/workspace`);
    expect(getCanonicalUrl("diff")).toBe(`${CANONICAL_ORIGIN}/diff`);
    expect(getCanonicalUrl("settings")).toBe(`${CANONICAL_ORIGIN}/settings`);
    expect(getCanonicalUrl("admin")).toBe(`${CANONICAL_ORIGIN}/admin`);
    expect(getCanonicalUrl("privacy", "https://example.com/")).toBe("https://example.com/privacy");
  });

  it("updates title, description, canonical, and robots meta on route navigation", () => {
    const { doc, getMeta, getCanonical } = createFakeDocument(true);

    const cases: ReadonlyArray<{
      readonly route: RouteTab;
      readonly title: string;
      readonly expectedRobots: "index, follow" | "noindex, nofollow";
      readonly expectedCanonical: string;
    }> = [
      {
        route: "overview",
        title: "Overview - PrismOar",
        expectedRobots: "index, follow",
        expectedCanonical: `${CANONICAL_ORIGIN}/`,
      },
      {
        route: "privacy",
        title: "Privacy Policy - PrismOar",
        expectedRobots: "index, follow",
        expectedCanonical: `${CANONICAL_ORIGIN}/privacy`,
      },
      {
        route: "terms",
        title: "Terms of Service - PrismOar",
        expectedRobots: "index, follow",
        expectedCanonical: `${CANONICAL_ORIGIN}/terms`,
      },
      {
        route: "workspace",
        title: "Workspace - PrismOar",
        expectedRobots: "noindex, nofollow",
        expectedCanonical: `${CANONICAL_ORIGIN}/workspace`,
      },
      {
        route: "diff",
        title: "Diff Viewer - PrismOar",
        expectedRobots: "noindex, nofollow",
        expectedCanonical: `${CANONICAL_ORIGIN}/diff`,
      },
      {
        route: "settings",
        title: "Settings - PrismOar",
        expectedRobots: "noindex, nofollow",
        expectedCanonical: `${CANONICAL_ORIGIN}/settings`,
      },
      {
        route: "admin",
        title: "Admin Console - PrismOar",
        expectedRobots: "noindex, nofollow",
        expectedCanonical: `${CANONICAL_ORIGIN}/admin`,
      },
    ];

    for (const testCase of cases) {
      applyRouteDocumentMetadata(doc, {
        title: testCase.title,
        route: testCase.route,
      });
      expect(doc.title).toBe(testCase.title);
      expect(getMeta("description")).toBe(ROUTE_SEO_META[testCase.route].description);
      expect(getMeta("robots")).toBe(testCase.expectedRobots);
      expect(getCanonical()).toBe(testCase.expectedCanonical);
    }
  });

  it("creates missing description, robots, and canonical head tags when absent", () => {
    const { doc, getMeta, getCanonical } = createFakeDocument(false);

    applyRouteDocumentMetadata(doc, {
      title: "Privacy Policy - PrismOar",
      route: "privacy",
    });

    expect(doc.title).toBe("Privacy Policy - PrismOar");
    expect(getMeta("description")).toBe(ROUTE_SEO_META.privacy.description);
    expect(getMeta("robots")).toBe("index, follow");
    expect(getCanonical()).toBe(`${CANONICAL_ORIGIN}/privacy`);
  });
});
