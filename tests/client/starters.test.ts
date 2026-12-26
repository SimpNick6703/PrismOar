import { describe, expect, it, vi } from "vitest";
import {
  STARTER_PATHS,
  fetchStarterBundles,
  formatStarterLoadError,
} from "../../src/client/starters.js";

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
});
