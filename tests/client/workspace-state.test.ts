import { describe, expect, it } from "vitest";
import {
  clampZoom,
  formatSubmitError,
  isMapNodeTarget,
  resolveModelsRefreshFailure,
  resolveSelectedModel,
  rollbackFailedMessage,
  type WorkspaceMessage,
  type WorkspaceModelItem,
} from "../../src/client/workspace-state.js";

describe("workspace-state pure helpers", () => {
  it("reconciles selected models cleanly and signals persistence only on fallback", () => {
    const models: readonly WorkspaceModelItem[] = [
      { id: "sarvam-105b", displayName: "Sarvam 105B" },
      { id: "prismoar-chat-v1", displayName: "PrismOar Chat" },
    ];

    expect(resolveSelectedModel("prismoar-chat-v1", models)).toEqual({
      selectedModel: "prismoar-chat-v1",
      shouldPersist: false,
    });

    expect(resolveSelectedModel("stale-model-id", models)).toEqual({
      selectedModel: "sarvam-105b",
      shouldPersist: true,
    });

    expect(resolveSelectedModel("stale-model-id", [])).toEqual({
      selectedModel: "",
      shouldPersist: false,
    });
  });

  it("clears stale models and selected model on refresh failure", () => {
    const withMsg = resolveModelsRefreshFailure("Upstream provider returned 502.");
    expect(withMsg).toEqual({
      models: [],
      selectedModel: "",
      errorMessage: "Upstream provider returned 502.",
    });

    const fallback = resolveModelsRefreshFailure(null);
    expect(fallback.models).toEqual([]);
    expect(fallback.selectedModel).toBe("");
    expect(fallback.errorMessage.length).toBeGreaterThan(0);
  });

  it("rolls back failed optimistic user messages without affecting earlier history", () => {
    const history: readonly WorkspaceMessage[] = [
      { id: "init-1", role: "system", text: "Ready", createdAtMs: 1 },
      { id: "u-100", role: "user", text: "Optimistic prompt", createdAtMs: 100 },
    ];

    const rolledBack = rollbackFailedMessage(history, "u-100");
    expect(rolledBack).toEqual([
      { id: "init-1", role: "system", text: "Ready", createdAtMs: 1 },
    ]);
  });

  it("formats caught submit errors safely", () => {
    expect(formatSubmitError(new TypeError("Failed to fetch"), "Fallback")).toBe("Failed to fetch");
    expect(formatSubmitError(new Error("   "), "Fallback")).toBe("Fallback");
    expect(formatSubmitError("unexpected", "Fallback")).toBe("Fallback");
  });

  it("guards non-Element targets in isMapNodeTarget without throwing", () => {
    expect(isMapNodeTarget(null)).toBe(false);
    expect(isMapNodeTarget({} as EventTarget)).toBe(false);
  });

  it("clamps zoom levels within [0.45, 2.5]", () => {
    expect(clampZoom(1, -100)).toBe(1.12);
    expect(clampZoom(1, 100)).toBe(0.89);
    expect(clampZoom(2.5, -100)).toBe(2.5);
    expect(clampZoom(0.45, 100)).toBe(0.45);
    expect(clampZoom(Number.NaN, -10)).toBe(1.12);
  });
});
