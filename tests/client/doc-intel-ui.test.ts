import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DocIntelPanel } from "../../src/client/components/workspace/DocIntelPanel.js";
import {
  parseDocIntelPollResult,
  parseDocIntelSubmitResult,
} from "../../src/client/components/workspace/useDocIntel.js";

describe("Document AI client parsers and panel", () => {
  it("validates submit and poll responses strictly", () => {
    expect(
      parseDocIntelSubmitResult({
        provider: "sarvam",
        jobId: "job_12345678",
        language: "mr-IN",
        status: "pending",
        fileSizeBytes: 2048,
        maxExtractedChars: 64000,
      }),
    ).toEqual({
      provider: "sarvam",
      jobId: "job_12345678",
      language: "mr-IN",
      status: "pending",
      fileSizeBytes: 2048,
      maxExtractedChars: 64000,
    });
    expect(parseDocIntelSubmitResult({ provider: "unknown" })).toBeNull();

    expect(
      parseDocIntelPollResult({
        provider: "azure",
        jobId: "res_12345678",
        status: "succeeded",
        extractedMarkdown: "# Heading",
        pageCount: 2,
        truncated: false,
      }),
    ).toEqual({
      provider: "azure",
      jobId: "res_12345678",
      status: "succeeded",
      extractedMarkdown: "# Heading",
      pageCount: 2,
      truncated: false,
      errorMessage: undefined,
    });
  });

  it("renders 23 language options, file limits, and Insert into Chat without inline styles", () => {
    const html = renderToStaticMarkup(
      createElement(DocIntelPanel, {
        provider: "sarvam",
        state: {
          kind: "completed",
          provider: "sarvam",
          jobId: "job_12345678",
          language: "hi-IN",
          markdown: "## सारांश\n\nमुख्य बिंदु",
          pageCount: 1,
          truncated: false,
        },
        onSubmitFile: async () => {},
        onInsertIntoChat: () => {},
        onReset: () => {},
        onDismiss: () => {},
      }),
    );
    expect(html).toContain("hi-IN");
    expect(html).toContain("ta-IN");
    expect(html).toContain("bn-IN");
    expect(html).toContain("sat-IN");
    expect(html).toContain("20 MB");
    expect(html).toContain("100 MB");
    expect(html).toContain("Insert into Chat");
    expect(html).toContain('accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg"');
    expect(html).not.toContain("style=");

    const azureHtml = renderToStaticMarkup(
      createElement(DocIntelPanel, {
        provider: "azure",
        state: { kind: "idle" },
        onSubmitFile: async () => {},
        onInsertIntoChat: () => {},
        onReset: () => {},
        onDismiss: () => {},
      }),
    );
    expect(azureHtml).toContain("10 MB");
    expect(azureHtml).toContain("28 MB base64 RAM guard");
    expect(azureHtml).not.toContain("style=");
  });
});
