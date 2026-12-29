import { describe, expect, it } from "vitest";
import {
  getReasoningEffortOptions,
  isGlm53Model,
  isTokenLimitFinishReason,
  normalizeReasoningEffortForModel,
  resolveDefaultMaxTokens,
} from "../../src/shared/reasoning.js";
import { estimatePdfPageCount } from "../../src/shared/doc-intel.js";

describe("model-aware reasoning effort and max_tokens helpers", () => {
  it("detects GLM 5.3 variants and returns exact effort options", () => {
    expect(isGlm53Model("glm5.3")).toBe(true);
    expect(isGlm53Model("glm-5.3")).toBe(true);
    expect(isGlm53Model("zai/glm-5.3-flash")).toBe(true);
    expect(isGlm53Model("sarvam-105b")).toBe(false);

    expect(getReasoningEffortOptions("glm5.3").map((o) => o.value)).toEqual([
      "default",
      "low",
      "high",
      "max",
    ]);
    expect(getReasoningEffortOptions("sarvam-105b").map((o) => o.value)).toEqual([
      "default",
      "low",
      "medium",
      "high",
    ]);
  });

  it("normalizes unsupported efforts back to default", () => {
    expect(normalizeReasoningEffortForModel("glm5.3", "max")).toBe("max");
    expect(normalizeReasoningEffortForModel("glm5.3", "medium")).toBe("default");
    expect(normalizeReasoningEffortForModel("sarvam-105b", "max")).toBe("default");
    expect(normalizeReasoningEffortForModel("sarvam-105b", "medium")).toBe("medium");
    expect(normalizeReasoningEffortForModel("sarvam-105b", undefined)).toBe("default");
  });

  it("resolves 16384 for GLM 5.3 and 4096 for Sarvam 105B/default, clamped to contextLength/2", () => {
    expect(resolveDefaultMaxTokens("glm5.3")).toBe(16_384);
    expect(resolveDefaultMaxTokens("glm-5.3", 1_048_576)).toBe(16_384);
    expect(resolveDefaultMaxTokens("glm5.3", 8_192)).toBe(4_096);
    expect(resolveDefaultMaxTokens("sarvam-105b")).toBe(4_096);
    expect(resolveDefaultMaxTokens("custom-model", 4_096)).toBe(2_048);
  });

  it("recognizes token-limit finish reasons", () => {
    expect(isTokenLimitFinishReason("length")).toBe(true);
    expect(isTokenLimitFinishReason("tokens")).toBe(true);
    expect(isTokenLimitFinishReason("max_tokens")).toBe(true);
    expect(isTokenLimitFinishReason("stop")).toBe(false);
    expect(isTokenLimitFinishReason(undefined)).toBe(false);
  });
});

describe("estimatePdfPageCount", () => {
  it("counts uncompressed /Type /Page objects and ignores /Type /Pages", () => {
    const pdf = `%PDF-1.4\n1 0 obj << /Type /Pages /Count 3 >> endobj\n2 0 obj << /Type /Page >> endobj\n3 0 obj << /Type /Page >> endobj\n4 0 obj << /Type /Page >> endobj\n%%EOF`;
    expect(estimatePdfPageCount(new TextEncoder().encode(pdf))).toBe(3);

    const encrypted = `%PDF-1.4\n/Encrypt << >>\n1 0 obj << /Type /Page >> endobj`;
    expect(estimatePdfPageCount(new TextEncoder().encode(encrypted))).toBeNull();

    const compressed = `%PDF-1.5\n1 0 obj << /Type /ObjStm >> endobj\n2 0 obj << /Type /Page >> endobj`;
    expect(estimatePdfPageCount(new TextEncoder().encode(compressed))).toBeNull();

    expect(estimatePdfPageCount(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
  });
});
