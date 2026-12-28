import { describe, expect, it } from "vitest";
import rawFixtures from "../fixtures/schema-cases.json" with { type: "json" };
import {
  countLines,
  validateBundle,
  validateFileEntry,
  validateGraph,
  validateSafeDocPath,
  type CartridgeBundle,
  type GraphDefinition,
  type LearningModeId,
} from "../../src/shared/cartridge-schema.js";
import { listModes, getModePlugin } from "../../src/shared/modes/registry.js";

interface PathCase {
  readonly name: string;
  readonly path: string;
  readonly valid: boolean;
  readonly code?: string;
}

interface LineCountCase {
  readonly name: string;
  readonly text: string;
  readonly lines: number;
}

interface BinarySample {
  readonly name: string;
  readonly content: string;
  readonly valid: boolean;
  readonly code?: string;
}

interface GraphCase {
  readonly name: string;
  readonly mode: "diagnose" | "guided_chat" | "quest";
  readonly nodes: readonly { readonly id: string; readonly label: string; readonly kind: string }[];
  readonly edges: readonly { readonly src: string; readonly dst: string; readonly label: string; readonly probability: number }[];
  readonly valid: boolean;
  readonly code?: string;
}

interface BundleCase {
  readonly name: string;
  readonly id: string;
  readonly title: string;
  readonly mode: string;
  readonly files?: readonly { readonly path: string; readonly content: string }[];
  readonly valid: boolean;
  readonly code?: string;
}

interface SchemaFixtures {
  readonly limits: {
    readonly maxFileBytes: number;
    readonly maxBundleBytes: number;
    readonly maxNodes: number;
    readonly maxEdges: number;
    readonly maxDiffLines: number;
    readonly maxExportLines: number;
  };
  readonly pathCases: readonly PathCase[];
  readonly lineCountCases: readonly LineCountCase[];
  readonly modes: readonly string[];
  readonly binarySamples: readonly BinarySample[];
  readonly graphCases: readonly GraphCase[];
  readonly bundleCases: readonly BundleCase[];
}

const fixtures = rawFixtures as SchemaFixtures;

describe("cartridge-schema parity validator", () => {
  it("validates allowed and disallowed paths identically to shared fixtures", () => {
    for (const tc of fixtures.pathCases) {
      const result = validateSafeDocPath(tc.path);
      expect(result.valid, tc.name).toBe(tc.valid);
      if (!tc.valid && tc.code !== undefined) {
        expect(result.code, tc.name).toBe(tc.code);
      }
    }
  });

  it("counts LF, CRLF, empty, and single-line text consistently", () => {
    for (const tc of fixtures.lineCountCases) {
      expect(countLines(tc.text), tc.name).toBe(tc.lines);
    }
  });

  it("rejects null-byte binary content even with a .md extension", () => {
    for (const tc of fixtures.binarySamples) {
      const result = validateFileEntry({ path: "notes/check.md", content: tc.content });
      expect(result.valid, tc.name).toBe(tc.valid);
      if (!tc.valid && tc.code !== undefined) {
        expect(result.code, tc.name).toBe(tc.code);
      }
    }
  });

  it("enforces file byte caps, diff line caps, and total export line caps", () => {
    const tooLargeFile = validateFileEntry({
      path: "notes/big.md",
      content: "x".repeat(fixtures.limits.maxFileBytes + 1),
    });
    expect(tooLargeFile.valid).toBe(false);
    expect(tooLargeFile.code).toBe("FILE_TOO_LARGE");

    const tooManyDiffLines = validateFileEntry({
      path: "patches/big.diff",
      content: Array.from({ length: fixtures.limits.maxDiffLines + 1 }, (_, i) => `+line ${i}`).join("\n"),
    });
    expect(tooManyDiffLines.valid).toBe(false);
    expect(tooManyDiffLines.code).toBe("DIFF_TOO_LONG");

    const bigExportBundle: CartridgeBundle = {
      id: "bundle-too-many-lines",
      title: "Too Many Lines",
      mode: "diagnose",
      graph: {
        nodes: [{ id: "start", label: "Start", kind: "symptom" }],
        edges: [],
      },
      files: [
        {
          path: "notes/part1.md",
          content: Array.from({ length: 1200 }, (_, i) => `a${i}`).join("\n"),
        },
        {
          path: "notes/part2.md",
          content: Array.from({ length: 900 }, (_, i) => `b${i}`).join("\n"),
        },
      ],
    };
    const bundleResult = validateBundle(bigExportBundle);
    expect(bundleResult.valid).toBe(false);
    expect(bundleResult.code).toBe("EXPORT_TOO_MANY_LINES");

    const fileChunk = "a".repeat(fixtures.limits.maxFileBytes);
    const fileCountForOverflow = Math.floor(fixtures.limits.maxBundleBytes / fixtures.limits.maxFileBytes) + 1;
    const oversizedBundle: CartridgeBundle = {
      id: "bundle-too-large",
      title: "Too Large Bundle",
      mode: "diagnose",
      graph: {
        nodes: [{ id: "start", label: "Start", kind: "symptom" }],
        edges: [],
      },
      files: Array.from({ length: fileCountForOverflow }, (_, i) => ({
        path: `notes/chunk-${i}.md`,
        content: fileChunk,
      })),
    };
    const oversizedResult = validateBundle(oversizedBundle);
    expect(oversizedResult.valid).toBe(false);
    expect(oversizedResult.code).toBe("BUNDLE_TOO_LARGE");
  });

  it("enforces graph node and edge count caps", () => {
    const tooManyNodes: GraphDefinition = {
      nodes: Array.from({ length: fixtures.limits.maxNodes + 1 }, (_, i) => ({
        id: `n${i}`,
        label: `Node ${i}`,
        kind: "symptom",
      })),
      edges: [],
    };
    const nodesResult = validateGraph(tooManyNodes);
    expect(nodesResult.valid).toBe(false);
    expect(nodesResult.code).toBe("TOO_MANY_NODES");

    const tooManyEdges: GraphDefinition = {
      nodes: [
        { id: "a", label: "A", kind: "symptom" },
        { id: "b", label: "B", kind: "terminal" },
      ],
      edges: Array.from({ length: fixtures.limits.maxEdges + 1 }, (_, i) => ({
        src: "a",
        dst: "b",
        label: `e${i}`,
        probability: 0.5,
      })),
    };
    const edgesResult = validateGraph(tooManyEdges);
    expect(edgesResult.valid).toBe(false);
    expect(edgesResult.code).toBe("TOO_MANY_EDGES");
  });

  it("validates graph cycles and dangling edge references", () => {
    for (const tc of fixtures.graphCases) {
      const graph: GraphDefinition = { nodes: tc.nodes, edges: tc.edges };
      const result = validateGraph(graph);
      expect(result.valid, tc.name).toBe(tc.valid);
      if (!tc.valid && tc.code !== undefined) {
        expect(result.code, tc.name).toBe(tc.code);
      }
    }
  });

  it("validates bundle metadata and learning modes identically to shared fixtures", () => {
    for (const tc of fixtures.bundleCases) {
      const bundle: CartridgeBundle = {
        id: tc.id,
        title: tc.title,
        mode: tc.mode as LearningModeId,
        graph: {
          nodes: [{ id: "start", label: "Start", kind: "symptom" }],
          edges: [],
        },
        files: tc.files ?? [],
      };
      const result = validateBundle(bundle);
      expect(result.valid, tc.name).toBe(tc.valid);
      if (!tc.valid && tc.code !== undefined) {
        expect(result.code, tc.name).toBe(tc.code);
      }
    }
  });

  it("registers all three learning modes via ModePlugin registry", () => {
    const modeIds = listModes().map((m) => m.id);
    expect(modeIds).toEqual(fixtures.modes);
    expect(getModePlugin("diagnose")?.promptSlug).toBe("mode.diagnose");
    expect(getModePlugin("guided_chat")?.promptSlug).toBe("mode.guided_chat");
    expect(getModePlugin("quest")?.promptSlug).toBe("mode.quest");
  });
});
