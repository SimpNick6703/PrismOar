import { describe, expect, it } from "vitest";
import {
  getModePlugin,
  isValidLearningMode,
  listModes,
  normalizeLearningMode,
} from "../../src/shared/modes/registry.js";

describe("learning mode registry", () => {
  it("lists all built-in modes and resolves plugins by id", () => {
    const modes = listModes();
    expect(modes.map((m) => m.id)).toEqual(["diagnose", "guided_chat", "quest"]);
    for (const mode of modes) {
      expect(getModePlugin(mode.id)).toEqual(mode);
    }
  });

  it("validates and normalizes learning mode identifiers", () => {
    expect(isValidLearningMode("guided_chat")).toBe(true);
    expect(isValidLearningMode("diagnose")).toBe(true);
    expect(isValidLearningMode("quest")).toBe(true);
    expect(isValidLearningMode("unknown")).toBe(false);
    expect(isValidLearningMode("")).toBe(false);

    expect(normalizeLearningMode("diagnose")).toBe("diagnose");
    expect(normalizeLearningMode("quest")).toBe("quest");
    expect(normalizeLearningMode("invalid")).toBe("guided_chat");
    expect(normalizeLearningMode("")).toBe("guided_chat");
  });
});
