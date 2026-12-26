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

  it("adds real-time checkpoints on unauthenticated user turns without assistant headings", () => {
    const map = buildLearningMap("Tokens Explained", [
      { role: "system", text: 'Ready to explore "Tokens Explained".' },
      { role: "user", text: "How do subword tokens map to IDs?" },
      { role: "system", text: "Recorded locally. Sign in for live AI replies and automatic checkpoints." },
      { role: "user", text: "Weather in Tokyo today?" },
      { role: "system", text: "Recorded locally. Sign in for live AI replies and automatic checkpoints." },
    ]);

    expect(
      map.nodes.some(
        (n) => n.kind === "checkpoint" && n.label.includes("How do subword tokens"),
      ),
    ).toBe(true);
    expect(map.nodes.some((n) => n.kind === "detour" && n.label.includes("Weather"))).toBe(true);
    expect(map.edges.some((e) => e.style === "solid")).toBe(true);
    expect(map.edges.some((e) => e.style === "dotted" && e.label === "detour")).toBe(true);
  });
});
