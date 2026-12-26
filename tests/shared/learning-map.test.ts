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
});
