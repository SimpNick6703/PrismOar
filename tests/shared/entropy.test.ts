import { describe, expect, it } from "vitest";
import rawFixtures from "../fixtures/schema-cases.json" with { type: "json" };
import { normalizedEntropy, shannonEntropy } from "../../src/shared/entropy.js";

interface EntropyCase {
  readonly name: string;
  readonly weights: readonly number[];
  readonly shannon: number;
  readonly normalized: number;
}

const entropyCases = (rawFixtures as { readonly entropyCases: readonly EntropyCase[] }).entropyCases;

describe("entropy", () => {
  it("returns 0 for empty or deterministic distributions", () => {
    expect(shannonEntropy([])).toBe(0);
    expect(shannonEntropy([1])).toBe(0);
    expect(shannonEntropy([1, 0, 0])).toBe(0);
    expect(normalizedEntropy([1, 0, 0])).toBe(0);
  });

  it("computes maximum entropy for uniform distributions", () => {
    expect(shannonEntropy([0.5, 0.5])).toBeCloseTo(1, 6);
    expect(normalizedEntropy([0.25, 0.25, 0.25, 0.25])).toBeCloseTo(1, 6);
  });

  it("normalizes unnormalized positive weights safely", () => {
    expect(shannonEntropy([2, 2])).toBeCloseTo(1, 6);
    expect(normalizedEntropy([0, 0])).toBe(0);
  });

  it("matches shared entropy edge fixtures without NaN or overflow", () => {
    for (const tc of entropyCases) {
      const h = shannonEntropy(tc.weights);
      const nh = normalizedEntropy(tc.weights);
      expect(Number.isFinite(h), tc.name).toBe(true);
      expect(Number.isFinite(nh), tc.name).toBe(true);
      expect(h, tc.name).toBeCloseTo(tc.shannon, 6);
      expect(nh, tc.name).toBeCloseTo(tc.normalized, 6);
    }
  });
});
