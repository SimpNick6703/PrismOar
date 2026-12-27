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

  it("falls back cleanly when topic titles end with colons or contain only colons", () => {
    const trailing = buildLearningMap("Distributed Systems:", []);
    expect(trailing.nodes[trailing.nodes.length - 1]?.label).toBe("Distributed Systems");

    const onlyColons = buildLearningMap(" : : ", []);
    expect(onlyColons.nodes[onlyColons.nodes.length - 1]?.label).toBe("Learning Goal");
  });

  it("truncates astral Unicode code points without producing lone surrogates", () => {
    const astral = String.fromCodePoint(0x1f680);
    const longTopic = `${"A".repeat(24)}${astral}${"B".repeat(10)}`;
    const map = buildLearningMap(longTopic, []);
    const goalLabel = map.nodes[map.nodes.length - 1]?.label ?? "";

    expect(goalLabel.endsWith("...")).toBe(true);
    // Verify no lone high or low UTF-16 surrogate exists in the truncated label.
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(goalLabel)).toBe(
      false,
    );
  });

  it("transitions merged branch nodes from upcoming to covered when a follow-up checkpoint merges them", () => {
    const map = buildLearningMap("Tokens Explained", [
      {
        role: "assistant",
        text: "## Key concepts\n1. **Cost**: per token\n2. **Latency**: output speed",
      },
      {
        role: "assistant",
        text: "## Cost deep dive\nPricing details.",
      },
    ]);

    const branches = map.nodes.filter((n) => n.kind === "branch");
    expect(branches).toHaveLength(2);
    for (const branch of branches) {
      expect(branch.status).toBe("covered");
    }
    const latestCheckpoint = map.nodes.find((n) => n.label.includes("Cost deep dive"));
    expect(latestCheckpoint?.status).toBe("active");
  });

  it("ignores markdown headings inside closed and unclosed fenced code blocks", () => {
    const map = buildLearningMap("Shell Scripting", [
      {
        role: "assistant",
        text: [
          "## Real Checkpoint",
          "```bash",
          "## Comment inside fence",
          "### Another fenced heading",
          "```",
          "```python",
          "## Unclosed fence heading",
        ].join("\n"),
      },
    ]);

    const checkpoints = map.nodes.filter((n) => n.kind === "checkpoint");
    expect(checkpoints.map((n) => n.label)).toEqual(["Real Checkpoint"]);
  });

  it("stacks multiple off-topic detours on distinct depths cleanly outside the widest branch lane", () => {
    const map = buildLearningMap("Tokens Explained", [
      {
        role: "assistant",
        text: "## Key properties\n1. **Deterministic**: same input\n2. **Model-specific**: vocab varies\n3. **Not word-aligned**: subwords\n4. **Special tokens**: EOS/BOS\n## Why it matters\nBilling and context limits.",
      },
      { role: "user", text: "Wait, does writing system architecture docs help with promotions?" },
      { role: "user", text: "Also why does serverless cold start happen in Python?" },
    ]);

    const branches = map.nodes.filter((n) => n.kind === "branch");
    const detours = map.nodes.filter((n) => n.kind === "detour");
    expect(branches).toHaveLength(4);
    expect(detours).toHaveLength(2);
    const maxBranchLane = Math.max(...branches.map((b) => b.lane));
    expect(detours[0]?.lane).toBeGreaterThanOrEqual(maxBranchLane + 1);
    expect(detours[1]?.lane).toBe(detours[0]?.lane);
    expect(detours[1]?.depth).toBeGreaterThan(detours[0]?.depth ?? 0);
  });

  it("respects explicit offTopic overrides from Sarvam Prism over token heuristics", () => {
    const map = buildLearningMap("Tokens Explained", [
      { role: "assistant", text: "## Tokenization\nSplitting text into tokens." },
      { role: "user", text: "Wait tokens actually remind me of laundry coins", offTopic: true },
      { role: "user", text: "Completely abstract question", offTopic: false },
    ]);
    const detours = map.nodes.filter((n) => n.kind === "detour");
    expect(detours).toHaveLength(1);
    expect(detours[0]?.label).toContain("Wait tokens");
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

