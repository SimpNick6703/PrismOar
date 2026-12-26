import { describe, expect, it } from "vitest";
import {
  isUnmodifiedPrimaryClick,
  pathToRoute,
  routeToPath,
  type RouteTab,
} from "../../src/client/routes.js";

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
});
