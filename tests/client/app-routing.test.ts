import { describe, expect, it } from "vitest";
import {
  initialRouteFromPath,
  isUnmodifiedPrimaryClick,
  pathForRoute,
} from "../../src/client/app/routing.js";
import { computeMapLayout, nodeStroke } from "../../src/client/components/workspace/types.js";
import { buildLearningMap } from "../../src/shared/learning-map.js";

describe("client app routing helpers", () => {
  it("maps known pathnames (with or without trailing slash) to RouteTab and defaults unknown paths to overview", () => {
    expect(initialRouteFromPath("/")).toBe("overview");
    expect(initialRouteFromPath("/workspace")).toBe("workspace");
    expect(initialRouteFromPath("/workspace/")).toBe("workspace");
    expect(initialRouteFromPath("/diff")).toBe("diff");
    expect(initialRouteFromPath("/settings")).toBe("settings");
    expect(initialRouteFromPath("/admin")).toBe("admin");
    expect(initialRouteFromPath("/privacy")).toBe("privacy");
    expect(initialRouteFromPath("/terms")).toBe("terms");
    expect(initialRouteFromPath("/does-not-exist")).toBe("overview");
  });

  it("formats browser URL paths for every RouteTab", () => {
    expect(pathForRoute("overview")).toBe("/");
    expect(pathForRoute("workspace")).toBe("/workspace");
    expect(pathForRoute("admin")).toBe("/admin");
    expect(pathForRoute("privacy")).toBe("/privacy");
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

describe("workspace map layout and nodeStroke helpers", () => {
  it("computes valid LR and TD coordinates for all learning map nodes", () => {
    const map = buildLearningMap("Edge Auth Security", [
      { role: "user", text: "How do PKCE and OAuth state cookies work?" },
      { role: "assistant", text: "PKCE binds the authorization code to a verifier." },
    ]);

    const lr = computeMapLayout(map, "LR");
    expect(lr.canvasW).toBeGreaterThanOrEqual(680);
    expect(lr.canvasH).toBeGreaterThanOrEqual(260);
    expect(lr.nodeCoords.size).toBe(map.nodes.length);

    const td = computeMapLayout(map, "TD");
    expect(td.canvasW).toBeGreaterThanOrEqual(460);
    expect(td.canvasH).toBeGreaterThanOrEqual(380);
    expect(td.nodeCoords.size).toBe(map.nodes.length);
  });

  it("maps node kinds and statuses to blueprint CSS variables", () => {
    expect(nodeStroke("goal", "upcoming")).toBe("var(--sage)");
    expect(nodeStroke("detour", "upcoming")).toBe("var(--amber)");
    expect(nodeStroke("branch", "upcoming")).toBe("var(--teal)");
    expect(nodeStroke("checkpoint", "active")).toBe("var(--amber)");
    expect(nodeStroke("start", "covered")).toBe("var(--accent)");
    expect(nodeStroke("checkpoint", "upcoming")).toBe("var(--border-strong)");
  });
});
