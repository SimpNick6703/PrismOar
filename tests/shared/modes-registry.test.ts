import { describe, expect, it } from "vitest";
import {
  getModePlugin,
  isValidLearningMode,
  listModes,
  normalizeLearningMode,
} from "../../src/shared/modes/registry.js";

describe("shared modes registry", () => {
  it("lists all registered canonical modes", () => {
    const ids = listModes().map((m) => m.id);
    expect(ids).toEqual(["diagnose", "guided_chat", "quest"]);
    expect(getModePlugin("diagnose")?.id).toBe("diagnose");
  });

  it("validates canonical mode IDs with isValidLearningMode", () => {
    expect(isValidLearningMode("diagnose")).toBe(true);
    expect(isValidLearningMode("guided_chat")).toBe(true);
    expect(isValidLearningMode("quest")).toBe(true);
    expect(isValidLearningMode("")).toBe(false);
    expect(isValidLearningMode("unknown_mode")).toBe(false);
    expect(isValidLearningMode("DIAGNOSE")).toBe(false);
  });

  it("normalizes unknown modes to the fallback with normalizeLearningMode", () => {
    expect(normalizeLearningMode("diagnose")).toBe("diagnose");
    expect(normalizeLearningMode("quest")).toBe("quest");
    expect(normalizeLearningMode("invalid")).toBe("guided_chat");
    expect(normalizeLearningMode("invalid", "diagnose")).toBe("diagnose");
  });
});
