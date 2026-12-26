import { describe, expect, it } from "vitest";
import { asNonEmptyString, asRecord, asString } from "../../src/shared/type-guards.js";

describe("shared type-guards", () => {
  it("narrows plain objects with asRecord and rejects null, arrays, and primitives", () => {
    expect(asRecord({ a: 1 })).toEqual({ a: 1 });
    expect(asRecord({})).toEqual({});
    expect(asRecord(null)).toBeNull();
    expect(asRecord(undefined)).toBeNull();
    expect(asRecord(["a", "b"])).toBeNull();
    expect(asRecord("hello")).toBeNull();
    expect(asRecord(42)).toBeNull();
    expect(asRecord(true)).toBeNull();
  });

  it("trims strings with asString and returns empty string for non-strings", () => {
    expect(asString("  hello  ")).toBe("hello");
    expect(asString("   ")).toBe("");
    expect(asString("")).toBe("");
    expect(asString(123)).toBe("");
    expect(asString(null)).toBe("");
    expect(asString(undefined)).toBe("");
    expect(asString({})).toBe("");
  });

  it("returns original non-empty strings with asNonEmptyString and undefined otherwise", () => {
    expect(asNonEmptyString("sarvam-105b")).toBe("sarvam-105b");
    expect(asNonEmptyString("  padded ")).toBe("  padded ");
    expect(asNonEmptyString("   ")).toBeUndefined();
    expect(asNonEmptyString("")).toBeUndefined();
    expect(asNonEmptyString(null)).toBeUndefined();
    expect(asNonEmptyString(42)).toBeUndefined();
  });
});
