import { describe, expect, it } from "vitest";
import { normalizedEntropy, shannonEntropy } from "../../src/shared/entropy.js";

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
});
