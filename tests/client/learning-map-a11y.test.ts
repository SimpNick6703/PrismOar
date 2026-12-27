import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  computeEdgeLabelOffset,
  computeEdgeLabelPill,
  describeMapNode,
  LearningMapSvgContent,
  wrapEdgeLabel,
} from "../../src/client/components/workspace/LearningMapSvgContent.js";
import {
  computeMapLayout,
  MAP_NODE_HALF_H,
  MAP_NODE_HALF_W,
} from "../../src/client/components/workspace/parsers.js";
import { buildStarterLearningMap } from "../../src/shared/learning-map.js";

interface Box {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

function boxesOverlap(a: Box, b: Box): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function extractPillBoxes(svgHtml: string): readonly Box[] {
  const boxes: Box[] = [];
  for (const match of svgHtml.matchAll(
    /class="ws-edge-label-pill" x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)"/g,
  )) {
    const x = Number(match[1]);
    const y = Number(match[2]);
    const width = Number(match[3]);
    const height = Number(match[4]);
    boxes.push({ left: x, right: x + width, top: y, bottom: y + height });
  }
  return boxes;
}

describe("LearningMap edge label wrapping, pills, and layout clearance", () => {
  it("keeps short labels on one line and wraps labels > 18 chars into at most 2 lines", () => {
    expect(wrapEdgeLabel("detour")).toEqual(["detour"]);
    expect(wrapEdgeLabel("   ")).toEqual([]);

    const wrapped = wrapEdgeLabel("inspect resolver errors (55%)");
    expect(wrapped).toHaveLength(2);
    for (const line of wrapped) {
      expect(line.length).toBeLessThanOrEqual(18);
    }

    const longToken = wrapEdgeLabel("supercalifragilisticexpialidocious123456");
    expect(longToken).toHaveLength(2);
    expect(longToken[0]?.length).toBeLessThanOrEqual(18);
    expect(longToken[1]?.length).toBeLessThanOrEqual(18);
    expect(longToken[1]?.endsWith("...")).toBe(true);
  });

  it("computes compact pill geometry and outward perpendicular offsets", () => {
    const singleLine = computeEdgeLabelPill("detour");
    expect(singleLine.lines).toEqual(["detour"]);
    expect(singleLine.height).toBe(17);
    expect(singleLine.width).toBeGreaterThanOrEqual(42);

    const twoLine = computeEdgeLabelPill("inspect resolver errors (55%)");
    expect(twoLine.lines).toHaveLength(2);
    expect(twoLine.height).toBe(28);
    expect(twoLine.width).toBeLessThanOrEqual(112);

    expect(computeEdgeLabelOffset({ x: 100, y: 100 }, { x: 400, y: 40 }, "LR", false)).toEqual({
      dx: 0,
      dy: -14,
    });
    expect(computeEdgeLabelOffset({ x: 100, y: 100 }, { x: 400, y: 180 }, "LR", false)).toEqual({
      dx: 0,
      dy: 14,
    });
    expect(computeEdgeLabelOffset({ x: 280, y: 66 }, { x: 145, y: 222 }, "TD", false)).toEqual({
      dx: -16,
      dy: 0,
    });
    expect(computeEdgeLabelOffset({ x: 280, y: 66 }, { x: 415, y: 222 }, "TD", false)).toEqual({
      dx: 16,
      dy: 0,
    });
    expect(computeEdgeLabelOffset({ x: 280, y: 66 }, { x: 550, y: 66 }, "TD", true)).toEqual({
      dx: 0,
      dy: 0,
    });
  });

  it("avoids LR edge-to-node overlaps and TD sibling edge-pill collisions", () => {
    const map = buildStarterLearningMap({
      nodes: [
        { id: "symptom", label: "Elevated 502 Spike", kind: "symptom" },
        { id: "dns", label: "Upstream DNS TTL Drift", kind: "hypothesis" },
        { id: "pool", label: "Connection Pool Exhaustion", kind: "hypothesis" },
        { id: "resolved", label: "Verified Mitigation", kind: "terminal" },
      ],
      edges: [
        { src: "symptom", dst: "dns", label: "inspect resolver errors", probability: 0.55 },
        { src: "symptom", dst: "pool", label: "check active sockets", probability: 0.45 },
        { src: "dns", dst: "resolved", label: "pin healthy resolver", probability: 0.8 },
        { src: "pool", dst: "resolved", label: "cap keep-alive timeout", probability: 0.7 },
      ],
    });

    for (const orientation of ["LR", "TD"] as const) {
      const layout = computeMapLayout(map, orientation);
      const html = renderToStaticMarkup(
        createElement(
          "svg",
          null,
          createElement(LearningMapSvgContent, {
            learningMap: map,
            nodeCoords: layout.nodeCoords,
            orientation,
            selectedNodeId: "symptom",
            onSelectNode: () => undefined,
          }),
        ),
      );

      expect(html).toContain('rx="4"');
      expect(html).toContain("<tspan");
      expect(html).not.toContain("style=");

      const pills = extractPillBoxes(html);
      expect(pills).toHaveLength(4);

      const nodeBoxes: Box[] = [];
      for (const pos of layout.nodeCoords.values()) {
        nodeBoxes.push({
          left: pos.x - MAP_NODE_HALF_W,
          right: pos.x + MAP_NODE_HALF_W,
          top: pos.y - MAP_NODE_HALF_H,
          bottom: pos.y + MAP_NODE_HALF_H,
        });
      }

      for (const pill of pills) {
        for (const nodeBox of nodeBoxes) {
          expect(boxesOverlap(pill, nodeBox), `${orientation} pill overlaps node`).toBe(false);
        }
      }

      for (let i = 0; i < pills.length; i += 1) {
        for (let j = i + 1; j < pills.length; j += 1) {
          expect(
            boxesOverlap(pills[i]!, pills[j]!),
            `${orientation} pill ${i} overlaps pill ${j}`,
          ).toBe(false);
        }
      }
    }
  });

  it("expands computeMapLayout spacing for labeled maps compared to unlabeled maps", () => {
    const unlabeled = {
      nodes: [
        { id: "a", label: "Start", kind: "start" as const, status: "covered" as const, depth: 0, lane: 0 },
        { id: "b", label: "Goal", kind: "goal" as const, status: "upcoming" as const, depth: 1, lane: 0 },
      ],
      edges: [{ id: "e1", src: "a", dst: "b", style: "solid" as const }],
    };
    const labeled = buildStarterLearningMap({
      nodes: [
        { id: "a", label: "Start", kind: "start" },
        { id: "b", label: "Goal", kind: "goal" },
      ],
      edges: [{ src: "a", dst: "b", label: "inspect resolver errors", probability: 0.55 }],
    });

    const lrUnlabeled = computeMapLayout(unlabeled, "LR");
    const lrLabeled = computeMapLayout(labeled, "LR");
    const lrGapUnlabeled = lrUnlabeled.nodeCoords.get("b")!.x - lrUnlabeled.nodeCoords.get("a")!.x;
    const lrGapLabeled = lrLabeled.nodeCoords.get("b")!.x - lrLabeled.nodeCoords.get("a")!.x;
    expect(lrGapLabeled).toBeGreaterThan(lrGapUnlabeled);
    expect(lrGapLabeled).toBeGreaterThanOrEqual(285);

    const tdUnlabeled = computeMapLayout(unlabeled, "TD");
    const tdLabeled = computeMapLayout(labeled, "TD");
    const tdGapUnlabeled = tdUnlabeled.nodeCoords.get("b")!.y - tdUnlabeled.nodeCoords.get("a")!.y;
    const tdGapLabeled = tdLabeled.nodeCoords.get("b")!.y - tdLabeled.nodeCoords.get("a")!.y;
    expect(tdGapLabeled).toBeGreaterThan(tdGapUnlabeled);
    expect(tdGapLabeled).toBeGreaterThanOrEqual(144);
  });
});

describe("LearningMap accessible node hit targets", () => {
  it("exposes full untruncated aria-label on rect[role=button] and hides visual text from screen readers", () => {
    const longTitle =
      "Investigate Upstream Connection Pool Exhaustion Under Peak Retry Storm";
    expect(describeMapNode({ label: longTitle, kind: "checkpoint" })).toBe(
      `${longTitle}, checkpoint`,
    );

    const map = {
      nodes: [
        {
          id: "n-long",
          label: longTitle,
          kind: "checkpoint" as const,
          status: "upcoming" as const,
          depth: 0,
          lane: 0,
        },
      ],
      edges: [],
    };
    const layout = computeMapLayout(map, "LR");
    const html = renderToStaticMarkup(
      createElement(
        "svg",
        null,
        createElement(LearningMapSvgContent, {
          learningMap: map,
          nodeCoords: layout.nodeCoords,
          orientation: "LR",
          selectedNodeId: "n-long",
          onSelectNode: () => undefined,
        }),
      ),
    );

    expect(html).toContain('<g data-map-node="true" class="ws-map-node">');
    expect(html).toContain(`<title>${longTitle}</title>`);
    expect(html).toContain(
      `<rect role="button" tabindex="0" aria-pressed="true" aria-label="${longTitle}, checkpoint"`,
    );
    expect(html).toContain('stroke="var(--border-control)"');
    expect(html).not.toContain('aria-labelledby="');
    expect(html.match(/<text aria-hidden="true"/g)).toHaveLength(2);
  });
});
