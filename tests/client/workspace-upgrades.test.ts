import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { OtlpDestinationCard } from "../../src/client/components/settings/OtlpDestinationCard.js";
import { MessageList } from "../../src/client/components/workspace/MessageList.js";
import { PaneResizer } from "../../src/client/components/workspace/PaneResizer.js";
import { WorkspaceToolbar } from "../../src/client/components/workspace/WorkspaceToolbar.js";

describe("workspace UX upgrades", () => {
  it("renders token-limit notice + Continue for partial replies and reasoning notice for empty length replies", () => {
    const partialHtml = renderToStaticMarkup(
      createElement(MessageList, {
        messages: [
          {
            id: "a1",
            role: "assistant",
            text: "First half of answer",
            createdAtMs: 1700000000000,
            finishReason: "length",
          },
          {
            id: "a2",
            role: "assistant",
            text: "",
            createdAtMs: 1700000001000,
            finishReason: "length",
          },
        ],
        signedIn: true,
        activeTtsMessageId: null,
        ttsStatus: "idle",
        ttsErrorMessage: null,
        onToggleSpeak: async () => {},
        onContinueReply: () => {},
        visibleCount: 30,
        onRevealEarlierLocal: () => {},
      }),
    );

    expect(partialHtml).toContain("First half of answer");
    expect(partialHtml).toContain("Stopped at the model output token limit");
    expect(partialHtml).toContain(">Continue</button>");
    expect(partialHtml).toContain("entire output token budget on reasoning");
    expect(partialHtml).not.toContain("style=");
  });

  it("renders accessible PaneResizer separator and GLM 5.3 reasoning effort options", () => {
    const resizerHtml = renderToStaticMarkup(
      createElement(PaneResizer, {
        orientation: "vertical",
        label: "Resize conversation width",
        value: 420,
        min: 300,
        max: 640,
        defaultValue: 400,
        onChange: () => {},
      }),
    );
    expect(resizerHtml).toContain('role="separator"');
    expect(resizerHtml).toContain('aria-orientation="vertical"');
    expect(resizerHtml).toContain('aria-valuenow="420"');
    expect(resizerHtml).not.toContain("style=");

    const toolbarHtml = renderToStaticMarkup(
      createElement(WorkspaceToolbar, {
        leftCollapsed: false,
        onToggleLeft: () => {},
        orientation: "TD",
        onSelectOrientation: () => {},
        chatCollapsed: false,
        onToggleChat: () => {},
        signedIn: true,
        activeThreadId: "thr_1",
        models: [{ id: "glm5.3", displayName: "GLM 5.3" }],
        selectedModel: "glm5.3",
        onSelectModel: () => {},
        reasoningEffort: "max",
        onSelectReasoningEffort: () => {},
        credits: null,
        importing: false,
        preparingGitSnapshot: false,
        onImportJsonFile: async () => {},
        onPrepareGitSnapshot: async () => {},
        onExportJson: () => {},
        workspaceError: null,
        onDismissError: () => {},
      }),
    );
    expect(toolbarHtml).toContain('aria-label="Reasoning effort"');
    expect(toolbarHtml).toContain("Effort: Default (Max)");
    expect(toolbarHtml).toContain("Effort: Max");
    expect(toolbarHtml).not.toContain("Effort: Medium");
    expect(toolbarHtml).not.toContain("style=");
  });

  it("renders OtlpDestinationCard with 1-destination limit, Basic guidance, opt-out controls, and zero inline styles", () => {
    const html = renderToStaticMarkup(
      createElement(OtlpDestinationCard, {
        onStatus: () => {},
      }),
    );
    expect(html).toContain("Custom OTLP Observability");
    expect(html).toContain("0 / 1 saved");
    expect(html).toContain("Limit: 1 destination per account.");
    expect(html).toContain("Basic &lt;base64-key&gt;");
    expect(html).toContain("Opt out of platform (system) OTLP tracing");
    expect(html).toContain("Prompt &amp; reply content");
    expect(html).not.toContain("style=");
  });
});
