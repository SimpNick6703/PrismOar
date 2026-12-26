import { describe, expect, it } from "vitest";
import { buildLearningMap } from "../../src/shared/learning-map.js";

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
});
