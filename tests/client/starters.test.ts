import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { parseCartridgeBundle } from "../../src/shared/runtime-guards.js";
import {
  STARTER_MANIFEST,
  STARTER_PATHS,
  fetchStarterBundles,
  formatStarterLoadError,
} from "../../src/client/starters.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

const VALID_BUNDLE = {
  id: "starter-test-1",
  title: "Test Starter",
  mode: "diagnose" as const,
  graph: {
    nodes: [
      {
        id: "n1",
        label: "Start",
        kind: "symptom",
        summary: "Initial symptom",
        probability: 0.7,
        confidence: 0.8,
      },
    ],
    edges: [],
  },
  files: [
    {
      path: "notes.md",
      content: "# Notes",
    },
  ],
};

describe("starter bundle loader", () => {
  it("loads and validates all starter bundles when responses are valid", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () =>
      new Response(JSON.stringify(VALID_BUNDLE), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const bundles = await fetchStarterBundles(STARTER_PATHS, fetchMock);
    expect(bundles).toHaveLength(STARTER_PATHS.length);
    expect(bundles[0]?.id).toBe("starter-test-1");
    expect(fetchMock).toHaveBeenCalledTimes(STARTER_PATHS.length);
  });

  it("throws a descriptive error when a starter fetch returns a non-OK status", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("Not Found", { status: 404 }),
    );

    await expect(
      fetchStarterBundles(["/starters/missing.json"], fetchMock),
    ).rejects.toThrow("Failed to fetch /starters/missing.json (HTTP 404)");
  });

  it("throws a descriptive error when a starter bundle fails runtime validation", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ id: "bad", title: "Invalid" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await expect(
      fetchStarterBundles(["/starters/corrupt.json"], fetchMock),
    ).rejects.toThrow("Invalid starter bundle at /starters/corrupt.json");
  });

  it("throws when a starter response contains invalid JSON", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("{not-json", { status: 200 }),
    );

    await expect(
      fetchStarterBundles(["/starters/broken.json"], fetchMock),
    ).rejects.toThrow();
  });

  it("formats unknown errors into a non-empty user-facing message", () => {
    expect(formatStarterLoadError(new Error("Invalid starter bundle at /starters/a.json"))).toBe(
      "Invalid starter bundle at /starters/a.json",
    );
    expect(formatStarterLoadError(new Error("   "))).toBe(
      "Unable to load starter bundles.",
    );
    expect(formatStarterLoadError("unexpected")).toBe(
      "Unable to load starter bundles.",
    );
  });

  it("keeps STARTER_MANIFEST and STARTER_PATHS in exact parity with public/starters/*.json", () => {
    const starterDir = resolve(ROOT, "public/starters");
    const filesOnDisk = readdirSync(starterDir)
      .filter((name) => name.endsWith(".json"))
      .sort();

    expect(STARTER_MANIFEST).toHaveLength(filesOnDisk.length);
    expect(STARTER_PATHS).toEqual(STARTER_MANIFEST.map((entry) => entry.path));

    const manifestPaths = STARTER_MANIFEST.map((entry) => entry.path).sort();
    expect(manifestPaths).toEqual(filesOnDisk.map((name) => `/starters/${name}`));

    for (const entry of STARTER_MANIFEST) {
      const fileName = entry.path.replace(/^\/starters\//, "");
      const raw: unknown = JSON.parse(readFileSync(resolve(starterDir, fileName), "utf8"));
      const parsed = parseCartridgeBundle(raw);
      expect(parsed).not.toBeNull();
      expect(entry.id).toBe(parsed?.id);
      expect(entry.title).toBe(parsed?.title);
      expect(entry.mode).toBe(parsed?.mode);
    }
  });
});
