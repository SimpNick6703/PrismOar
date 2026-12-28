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

  it("matches 3-char tokens only by exact equality while matching 4-char prefixes", () => {
    const map = buildLearningMap("SQL Basics", [
      { role: "assistant", text: "## SQL Joins\nCombining relational tables." },
      { role: "user", text: "Does sql index lookups cleanly?" },
      { role: "user", text: "Does sqlite store local files?" },
      { role: "user", text: "What about joining multiple rows?" },
    ]);

    const detours = map.nodes.filter((n) => n.kind === "detour");
    expect(detours).toHaveLength(1);
    expect(detours[0]?.label).toContain("Does sqlite");
  });

  it("enforces 18-node and 4-detour caps cleanly on long threads", () => {
    const messages: Array<{ role: "user" | "assistant"; text: string }> = [];
    for (let i = 1; i <= 25; i += 1) {
      messages.push({
        role: "assistant",
        text: `## Topic Checkpoint ${i}\nDetails for section ${i}.`,
      });
      if (i <= 8) {
        messages.push({
          role: "user",
          text: `Unrelated zebra giraffe question number ${i}`,
        });
      }
    }

    const map = buildLearningMap("Graph Theory", messages);
    const checkpoints = map.nodes.filter((n) => n.kind === "checkpoint");
    const detours = map.nodes.filter((n) => n.kind === "detour");

    expect(checkpoints).toHaveLength(18);
    expect(detours).toHaveLength(4);
    expect(checkpoints[0]?.label).toBe("Topic Checkpoint 1");
    expect(checkpoints[17]?.label).toBe("Topic Checkpoint 18");
  });

  it("ignores headings inside tilde fences and 4-backtick fences until a matching closing fence", () => {
    const map = buildLearningMap("Fence Handling", [
      {
        role: "assistant",
        text: [
          "## Before Fences",
          "~~~markdown",
          "## Inside Tilde Fence",
          "```",
          "### Still Inside Tilde",
          "~~~",
          "## Between Fences",
          "````markdown",
          "## Inside Four Backticks",
          "```",
          "### Still Inside Four Backticks",
          "````",
          "## After Fences",
        ].join("\n"),
      },
    ]);

    const checkpoints = map.nodes.filter((n) => n.kind === "checkpoint");
    expect(checkpoints.map((n) => n.label)).toEqual([
      "Before Fences",
      "Between Fences",
      "After Fences",
    ]);
  });

  it("enforces the 18-node cap when a section near the cap fans out branches", () => {
    const messages: Array<{ role: "user" | "assistant"; text: string }> = [];
    for (let i = 1; i <= 16; i += 1) {
      messages.push({
        role: "assistant",
        text: `## Checkpoint ${i}\nDetails ${i}.`,
      });
    }
    messages.push({
      role: "assistant",
      text: [
        "## Final Branching Section",
        "1. **Branch A**: first",
        "2. **Branch B**: second",
        "3. **Branch C**: third",
      ].join("\n"),
    });

    const map = buildLearningMap("Branch Cap Topic", messages);
    const contentNodes = map.nodes.filter((n) => n.kind === "checkpoint" || n.kind === "branch");
    expect(contentNodes.length).toBeLessThanOrEqual(18);
  });

  it("places node-goal at a depth strictly greater than the deepest stacked detour", () => {
    const map = buildLearningMap("Tokens Explained", [
      { role: "assistant", text: "## Token Basics\nShort intro." },
      { role: "user", text: "Completely unrelated coffee roasting question", offTopic: true },
      { role: "user", text: "Another unrelated gardening question", offTopic: true },
      { role: "user", text: "Third unrelated sailing question", offTopic: true },
    ]);

    const goal = map.nodes.find((n) => n.id === "node-goal");
    const detours = map.nodes.filter((n) => n.kind === "detour");
    expect(detours).toHaveLength(3);
    const maxDetourDepth = Math.max(...detours.map((d) => d.depth));
    expect(goal).toBeDefined();
    expect(goal?.depth).toBeGreaterThan(maxDetourDepth);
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

  it("computes exact longest-path depths on dense DAGs in topological order", () => {
    const map = buildStarterLearningMap({
      nodes: [
        { id: "n0", label: "Root", kind: "start" },
        { id: "n1", label: "Step 1", kind: "checkpoint" },
        { id: "n2", label: "Step 2", kind: "checkpoint" },
        { id: "n3", label: "Step 3", kind: "checkpoint" },
        { id: "n4", label: "Step 4", kind: "checkpoint" },
        { id: "n5", label: "Goal", kind: "terminal" },
      ],
      edges: [
        { src: "n0", dst: "n5", label: "shortcut", probability: 0.1 },
        { src: "n0", dst: "n3", label: "skip", probability: 0.2 },
        { src: "n0", dst: "n1", label: "step", probability: 0.7 },
        { src: "n1", dst: "n4", label: "jump", probability: 0.3 },
        { src: "n1", dst: "n2", label: "next", probability: 0.7 },
        { src: "n2", dst: "n5", label: "direct", probability: 0.2 },
        { src: "n2", dst: "n3", label: "next", probability: 0.8 },
        { src: "n3", dst: "n4", label: "next", probability: 1.0 },
        { src: "n4", dst: "n5", label: "finish", probability: 1.0 },
      ],
    });

    const depthById = new Map(map.nodes.map((n) => [n.id, n.depth]));
    expect(depthById.get("n0")).toBe(0);
    expect(depthById.get("n1")).toBe(1);
    expect(depthById.get("n2")).toBe(2);
    expect(depthById.get("n3")).toBe(3);
    expect(depthById.get("n4")).toBe(4);
    expect(depthById.get("n5")).toBe(5);
  });

  it("terminates safely with finite depths on self-loops, pure cycles, and reachable cycles", () => {
    const selfLoop = buildStarterLearningMap({
      nodes: [{ id: "loop", label: "Self Loop", kind: "checkpoint" }],
      edges: [{ src: "loop", dst: "loop", label: "retry", probability: 1.0 }],
    });
    expect(selfLoop.nodes).toHaveLength(1);
    expect(selfLoop.nodes[0]?.depth).toBe(0);
    expect(selfLoop.nodes[0]?.lane).toBe(0);

    const pureCycle = buildStarterLearningMap({
      nodes: [
        { id: "a", label: "Alpha", kind: "checkpoint" },
        { id: "b", label: "Beta", kind: "checkpoint" },
        { id: "c", label: "Gamma", kind: "checkpoint" },
      ],
      edges: [
        { src: "a", dst: "b", label: "to-b", probability: 1.0 },
        { src: "b", dst: "c", label: "to-c", probability: 1.0 },
        { src: "c", dst: "a", label: "to-a", probability: 1.0 },
      ],
    });
    expect(pureCycle.nodes.map((n) => [n.id, n.depth])).toEqual([
      ["a", 0],
      ["b", 1],
      ["c", 2],
    ]);

    const reachableCycle = buildStarterLearningMap({
      nodes: [
        { id: "root", label: "Start", kind: "start" },
        { id: "a", label: "Loop A", kind: "checkpoint" },
        { id: "b", label: "Loop B", kind: "checkpoint" },
        { id: "tail", label: "Exit", kind: "terminal" },
      ],
      edges: [
        { src: "root", dst: "a", label: "enter", probability: 1.0 },
        { src: "a", dst: "b", label: "cycle", probability: 0.6 },
        { src: "b", dst: "a", label: "back", probability: 1.0 },
        { src: "a", dst: "tail", label: "exit", probability: 0.4 },
      ],
    });
    const reachableDepths = new Map(reachableCycle.nodes.map((n) => [n.id, n.depth]));
    expect(reachableDepths.get("root")).toBe(0);
    expect(reachableDepths.get("a")).toBe(1);
    expect(reachableDepths.get("b")).toBe(2);
    expect(reachableDepths.get("tail")).toBe(2);
    for (const node of reachableCycle.nodes) {
      expect(Number.isFinite(node.depth)).toBe(true);
      expect(Number.isFinite(node.lane)).toBe(true);
    }
  });

  it("ignores dangling edges when computing primary solid edges and clamps non-finite or out-of-range probabilities", () => {
    const map = buildStarterLearningMap({
      nodes: [
        { id: "start", label: "Start", kind: "start" },
        { id: "opt-a", label: "Option A", kind: "option" },
        { id: "opt-b", label: "Option B", kind: "option" },
        { id: "goal", label: "Goal", kind: "terminal" },
      ],
      edges: [
        { src: "start", dst: "missing-node", label: "dangling", probability: 0.95 },
        { src: "start", dst: "opt-a", label: "likely", probability: 0.6 },
        { src: "start", dst: "opt-b", label: "unlikely", probability: 0.3 },
        { src: "opt-a", dst: "goal", label: "nan-prob", probability: Number.NaN },
        { src: "opt-b", dst: "goal", label: "over-prob", probability: 1.75 },
      ],
    });

    const edgeA = map.edges.find((e) => e.src === "start" && e.dst === "opt-a");
    const edgeB = map.edges.find((e) => e.src === "start" && e.dst === "opt-b");
    const nanEdge = map.edges.find((e) => e.src === "opt-a" && e.dst === "goal");
    const overEdge = map.edges.find((e) => e.src === "opt-b" && e.dst === "goal");

    expect(edgeA?.style).toBe("solid");
    expect(edgeB?.style).toBe("dotted");
    expect(nanEdge?.label).toBe("nan-prob (0%)");
    expect(overEdge?.label).toBe("over-prob (100%)");
    for (const edge of map.edges) {
      expect(edge.label).not.toContain("NaN");
      expect(edge.label).toMatch(/\(\d+%\)$/);
    }
  });
});

