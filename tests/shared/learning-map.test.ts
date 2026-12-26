import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { CartridgeBundle } from "../../src/shared/cartridge-schema.js";
import { buildLearningMap, buildStarterLearningMap } from "../../src/shared/learning-map.js";

const STARTER_FILES = [
  "outage-root-cause-lab.json",
  "system-design-tradeoffs.json",
  "auth-edge-security.json",
] as const;

describe("dynamic learning-map builder", () => {
  it("always starts with Start and ends with Goal using the thread topic", () => {
    const map = buildLearningMap("Learning AI Basics: Tokens Explained", []);
    expect(map.nodes[0]?.kind).toBe("start");
    expect(map.nodes[map.nodes.length - 1]?.kind).toBe("goal");
    expect(map.nodes[map.nodes.length - 1]?.label).toContain("Tokens Explained");
  });

  it("extracts checkpoint nodes from conversation headings and marks detours dotted", () => {
    const map = buildLearningMap("Tokens Explained", [
      { role: "user", text: "What are tokens and how are they calculated?" },
      {
        role: "assistant",
        text: "## What are tokens\nChunks of text.\n## Subword tokenization\nBPE splits text.",
      },
      { role: "user", text: "Wait, what is the weather in Tokyo?" },
    ]);

    expect(map.nodes.some((n) => n.kind === "checkpoint" && n.label.includes("What are tokens"))).toBe(true);
    expect(map.nodes.some((n) => n.kind === "detour")).toBe(true);
    expect(map.edges.some((e) => e.style === "dotted")).toBe(true);
    expect(map.edges.some((e) => e.style === "solid")).toBe(true);
  });

  it("splits parallel sub-topics into branches that fan out from a shared parent", () => {
    const map = buildLearningMap("Tokens Explained", [
      { role: "user", text: "Explain tokens" },
      {
        role: "assistant",
        text: "## Key concepts\n1. **Cost**: billed per token\n2. **Context limits**: fits in window\n3. **Latency**: output speed",
      },
      { role: "user", text: "Lets explore things one by one" },
      { role: "assistant", text: "## Cost deep dive\nInput vs output pricing." },
    ]);

    const edgesFromKey = map.edges.filter((e) => {
      const srcNode = map.nodes.find((n) => n.id === e.src);
      return srcNode?.label.includes("Key concepts");
    });
    expect(edgesFromKey.length).toBeGreaterThanOrEqual(2);
    expect(map.nodes.some((n) => n.label.includes("Cost deep dive"))).toBe(true);
  });
});

describe("starter cartridge learning-map converter", () => {
  const startersDir = fileURLToPath(new URL("../../public/starters", import.meta.url));

  for (const fileName of STARTER_FILES) {
    it(`converts ${fileName} into a valid 4-node LearningMap DAG with probability-labeled edges`, () => {
      const bundle = JSON.parse(
        readFileSync(resolve(startersDir, fileName), "utf8"),
      ) as CartridgeBundle;
      const map = buildStarterLearningMap(bundle.graph);

      expect(map.nodes).toHaveLength(4);
      expect(map.edges.length).toBeGreaterThanOrEqual(3);
      expect(map.edges.length).toBeLessThanOrEqual(4);

      expect(map.nodes.some((n) => n.kind === "start" && n.depth === 0)).toBe(true);
      expect(map.nodes.some((n) => n.kind === "goal")).toBe(true);

      for (const node of map.nodes) {
        expect(Number.isFinite(node.depth)).toBe(true);
        expect(Number.isFinite(node.lane)).toBe(true);
      }

      const nodeIds = new Set(map.nodes.map((n) => n.id));
      for (const edge of map.edges) {
        expect(nodeIds.has(edge.src)).toBe(true);
        expect(nodeIds.has(edge.dst)).toBe(true);
        expect(edge.label).toMatch(/\(\d+%\)$/);
      }
    });
  }

  it("fans out parallel starter branches symmetrically across lanes", () => {
    const bundle = JSON.parse(
      readFileSync(resolve(startersDir, "outage-root-cause-lab.json"), "utf8"),
    ) as CartridgeBundle;
    const map = buildStarterLearningMap(bundle.graph);

    const depth1Nodes = map.nodes.filter((n) => n.depth === 1);
    expect(depth1Nodes).toHaveLength(2);
    expect(depth1Nodes.map((n) => n.lane)).toEqual([-0.5, 0.5]);
    expect(depth1Nodes.every((n) => n.kind === "branch")).toBe(true);
  });

  it("handles an empty starter graph gracefully", () => {
    const map = buildStarterLearningMap({ nodes: [], edges: [] });
    expect(map.nodes).toEqual([]);
    expect(map.edges).toEqual([]);
  });
});

