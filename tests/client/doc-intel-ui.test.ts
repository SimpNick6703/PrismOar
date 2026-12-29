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
    expect(html).toContain(
      '<div class="panel-head ws-git-panel-head"><h2>Document AI (Sarvam)</h2>',
    );
    expect(html).not.toContain("<strong>Document AI");
    expect(html).toContain(
      '<div class="ws-doc-result"><div class="ws-git-panel-head"><span class="starter-meta">Ready to insert',
    );
    expect(html).toContain("hi-IN");
    expect(html).toContain("ta-IN");
    expect(html).toContain("bn-IN");
    expect(html).toContain("sat-IN");
    expect(html).toContain("20 MB");
    expect(html).toContain("100 MB");
    expect(html).toContain("Insert into Chat");
    expect(html).toContain('accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg"');
    expect(html).toContain(
      'aria-label="Upload PDF / Image, PDF, PNG, or JPEG for text extraction"',
    );
    expect(html).toContain("<code>.pdf</code>");
    expect(html).toContain("<code>.png</code>");
    expect(html).toContain("<code>.jpg</code>/<code>.jpeg</code>");
    expect(html).not.toContain("`.pdf`");
    expect(html).toContain('<div class="ws-doc-result">');
    expect(html).not.toContain('<div class="ws-doc-result" role="status"');
    expect(html).toContain(
      '<div class="scrollable-region ws-doc-preview" tabindex="0" role="region" aria-label="Extracted document preview" lang="hi-IN">',
    );
    expect(html).toContain(
      'role="status" aria-live="polite" aria-atomic="true">Extracted 1 page(s)',
    );
    expect(html).not.toContain("style=");

    const pollingHtml = renderToStaticMarkup(
      createElement(DocIntelPanel, {
        provider: "sarvam",
        state: { kind: "polling", provider: "sarvam", jobId: "job_1", language: "hi-IN", attempt: 2 },
        onSubmitFile: async () => {},
        onInsertIntoChat: () => {},
        onReset: () => {},
        onDismiss: () => {},
      }),
    );
    expect(pollingHtml).toContain('aria-label="Processing..., PDF or image extraction"');
    expect(pollingHtml).toContain('role="status" aria-live="polite" aria-atomic="true">Extracting text (hi-IN, poll #2)...');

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

  it("normalizes od-IN to or-IN and omits lang for empty fallback or invalid language", () => {
    const odiaHtml = renderToStaticMarkup(
      createElement(DocIntelPanel, {
        provider: "sarvam",
        state: {
          kind: "completed",
          provider: "sarvam",
          jobId: "job_odia_1234",
          language: "od-IN",
          markdown: "## ସାରାଂଶ\n\nମୁଖ୍ୟ ବିନ୍ଦୁ",
          pageCount: 1,
          truncated: false,
        },
        onSubmitFile: async () => {},
        onInsertIntoChat: () => {},
        onReset: () => {},
        onDismiss: () => {},
      }),
    );
    expect(odiaHtml).toContain(
      '<div class="scrollable-region ws-doc-preview" tabindex="0" role="region" aria-label="Extracted document preview" lang="or-IN">',
    );
    expect(odiaHtml).toContain("Ready to insert (1 page(s) · od-IN)");

    const emptyFallbackHtml = renderToStaticMarkup(
      createElement(DocIntelPanel, {
        provider: "sarvam",
        state: {
          kind: "completed",
          provider: "sarvam",
          jobId: "job_empty_1234",
          language: "ta-IN",
          markdown: "   \n\t  ",
          pageCount: 1,
          truncated: false,
        },
        onSubmitFile: async () => {},
        onInsertIntoChat: () => {},
        onReset: () => {},
        onDismiss: () => {},
      }),
    );
    expect(emptyFallbackHtml).toContain(
      '<div class="scrollable-region ws-doc-preview" tabindex="0" role="region" aria-label="Extracted document preview"><span class="starter-meta">No readable text was detected in this document.</span></div>',
    );
    expect(emptyFallbackHtml).not.toContain('lang="ta-IN"');

    const invalidLangHtml = renderToStaticMarkup(
      createElement(DocIntelPanel, {
        provider: "sarvam",
        state: {
          kind: "completed",
          provider: "sarvam",
          jobId: "job_invalid_1234",
          language: "xx-INVALID",
          markdown: "Extracted text",
          pageCount: 1,
          truncated: false,
        },
        onSubmitFile: async () => {},
        onInsertIntoChat: () => {},
        onReset: () => {},
        onDismiss: () => {},
      }),
    );
    expect(invalidLangHtml).toContain(
      '<div class="scrollable-region ws-doc-preview" tabindex="0" role="region" aria-label="Extracted document preview">',
    );
    expect(invalidLangHtml).not.toContain('lang="xx-INVALID"');
  });
});
