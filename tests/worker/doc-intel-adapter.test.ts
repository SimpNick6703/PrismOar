import { describe, expect, it, vi } from "vitest";
import { DOC_INTEL_LIMITS } from "../../src/shared/doc-intel.js";
import { ResponseSizeLimitError } from "../../src/worker/outbound-fetch.js";
import {
  pollAzureDocJob,
  submitAzureDocJob,
} from "../../src/worker/providers/doc-intel/azure.js";
import {
  formatSarvamResultsMarkdown,
  pollSarvamDocJob,
  submitSarvamDocJob,
} from "../../src/worker/providers/doc-intel/sarvam.js";

const PDF_SAMPLE = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]);
const PDF_BLOB = new Blob([PDF_SAMPLE], { type: "application/pdf" });

describe("Sarvam Document AI adapter", () => {
  it("submits multipart/form-data with api-subscription-key, BCP-47 language, output_format=json, and single-Blob forwarding", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe("https://api.sarvam.ai/doc-ai/v1/job/parse");
      const headers = new Headers(init?.headers);
      expect(headers.get("api-subscription-key")).toBe("sk_sarvam_test_123456");
      expect(headers.get("Content-Type")).toBeNull();
      expect(init?.body).toBeInstanceOf(FormData);
      const fd = init?.body as FormData;
      expect(fd.get("language")).toBe("hi-IN");
      expect(fd.get("output_format")).toBe("json");
      const uploaded = fd.get("file");
      expect(uploaded).toBeInstanceOf(File);
      expect((uploaded as File).name).toBe("doc-safe-id.pdf");
      expect(new Uint8Array(await (uploaded as File).arrayBuffer())).toEqual(PDF_SAMPLE);
      return new Response(JSON.stringify({ job_id: "job_12345678", status: "pending" }), {
        status: 202,
        headers: { "Content-Type": "application/json" },
      });
    });

    const result = await submitSarvamDocJob(
      { apiKey: "sk_sarvam_test_123456" },
      {
        file: PDF_BLOB,
        safeFilename: "doc-safe-id.pdf",
        mimeType: "application/pdf",
        language: "hi-IN",
      },
      fetchMock,
    );
    expect(result).toEqual({ provider: "sarvam", jobId: "job_12345678", status: "pending" });
  });

  it("rejects non-conforming Sarvam submit job_id values", async () => {
    for (const badJobId of ["short", "../escape", "bad job id!", "x".repeat(129)]) {
      const badFetch = vi.fn<typeof fetch>(async () =>
        new Response(JSON.stringify({ job_id: badJobId, status: "pending" }), {
          status: 202,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await expect(
        submitSarvamDocJob(
          { apiKey: "sk_sarvam_test_123456" },
          {
            file: PDF_BLOB,
            safeFilename: "doc-safe-id.pdf",
            mimeType: "application/pdf",
            language: "en-IN",
          },
          badFetch,
        ),
      ).rejects.toThrow(/job_id/i);
    }
  });

  it("resets pageCount when documents[*].pages has empty blocks and root.pages provides fallback content", () => {
    const formatted = formatSarvamResultsMarkdown({
      documents: [
        {
          pages: [
            { page_number: 1, blocks: [] },
            { page_number: 2, blocks: [{ reading_order: 1, text: "   " }] },
          ],
        },
      ],
      pages: [
        { page_number: 1, blocks: [{ reading_order: 1, layout_tag: "paragraph", text: "Page one" }] },
        { page_number: 2, blocks: [{ reading_order: 1, layout_tag: "paragraph", text: "Page two" }] },
      ],
    });
    expect(formatted.pageCount).toBe(2);
    expect(formatted.markdown).toBe("Page one\n\n---\n\nPage two");
  });

  it("rejects oversized Sarvam submit, status, and results JSON responses", async () => {
    const oversizedHeaderFetch = vi.fn<typeof fetch>(async () =>
      new Response("{}", {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(10 * 1024 * 1024),
        },
      }),
    );

    await expect(
      submitSarvamDocJob(
        { apiKey: "sk_sarvam_test_123456" },
        {
          file: PDF_BLOB,
          safeFilename: "doc-safe-id.pdf",
          mimeType: "application/pdf",
          language: "en-IN",
        },
        oversizedHeaderFetch,
      ),
    ).rejects.toThrow(/exceeds/i);

    await expect(
      pollSarvamDocJob(
        { apiKey: "sk_sarvam_test_123456" },
        "job_12345678",
        oversizedHeaderFetch,
      ),
    ).rejects.toThrow(/exceeds/i);

    const oversizedResultsFetch = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith("/status")) {
        return new Response(
          JSON.stringify({ job_id: "job_12345678", status: "completed", usage: { pages_total: 1 } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(10 * 1024 * 1024),
        },
      });
    });

    await expect(
      pollSarvamDocJob(
        { apiKey: "sk_sarvam_test_123456" },
        "job_12345678",
        oversizedResultsFetch,
      ),
    ).rejects.toThrow(/exceeds/i);
  });

  it("sorts structured blocks by reading_order and polls completed results in <= 2 calls", async () => {
    const formatted = formatSarvamResultsMarkdown({
      documents: [
        {
          pages: [
            {
              page_number: 1,
              blocks: [
                { reading_order: 2, layout_tag: "paragraph", text: "Details here." },
                { reading_order: 1, layout_tag: "heading", text: "Chapter 1" },
              ],
            },
          ],
        },
      ],
    });
    expect(formatted.pageCount).toBe(1);
    expect(formatted.markdown).toBe("## Chapter 1\n\nDetails here.");

    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      const target = String(url);
      if (target.endsWith("/status")) {
        return new Response(
          JSON.stringify({
            job_id: "job_12345678",
            status: "completed",
            usage: { pages_total: 1 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          documents: [
            { pages: [{ page_number: 1, blocks: [{ reading_order: 1, layout_tag: "paragraph", text: "नमस्ते" }] }] },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const polled = await pollSarvamDocJob(
      { apiKey: "sk_sarvam_test_123456" },
      "job_12345678",
      fetchMock,
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(polled.status).toBe("succeeded");
    expect(polled.extractedMarkdown).toBe("नमस्ते");
  });

  it("rejects Sarvam /results responses above 2 MiB (Content-Length and chunked) with ResponseSizeLimitError and cancels streams early", async () => {
    const TWO_MIB = 2 * 1024 * 1024;
    let headerCanceled = false;
    const headerStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{}"));
      },
      cancel() {
        headerCanceled = true;
      },
    });

    const headerOverflowFetch = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith("/status")) {
        return new Response(
          JSON.stringify({ job_id: "job_2mib_hdr", status: "completed", usage: { pages_total: 4 } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(headerStream, {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(TWO_MIB + 1),
        },
      });
    });

    await expect(
      pollSarvamDocJob({ apiKey: "sk_sarvam_test_123456" }, "job_2mib_hdr", headerOverflowFetch),
    ).rejects.toBeInstanceOf(ResponseSizeLimitError);
    expect(headerCanceled).toBe(true);

    let chunkedCanceled = false;
    let chunksEmitted = 0;
    const chunkSize = 512 * 1024;
    const chunkedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksEmitted += 1;
        if (chunksEmitted > 10) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(chunkSize).fill(65));
      },
      cancel() {
        chunkedCanceled = true;
      },
    });

    const chunkedOverflowFetch = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith("/status")) {
        return new Response(
          JSON.stringify({ job_id: "job_2mib_chk", status: "completed", usage: { pages_total: 4 } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(chunkedStream, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    await expect(
      pollSarvamDocJob({ apiKey: "sk_sarvam_test_123456" }, "job_2mib_chk", chunkedOverflowFetch),
    ).rejects.toBeInstanceOf(ResponseSizeLimitError);
    expect(chunkedCanceled).toBe(true);
    expect(chunksEmitted).toBeLessThan(10);
  });

  it("stops extracting Sarvam page blocks once output exceeds maxExtractedChars while preserving accurate pageCount", () => {
    let skippedPagesRead = 0;
    const makeLazyPage = (pageNumber: number): Record<string, unknown> => {
      const page: Record<string, unknown> = { page_number: pageNumber };
      Object.defineProperty(page, "blocks", {
        enumerable: true,
        get(): unknown[] {
          skippedPagesRead += 1;
          return [{ reading_order: 1, layout_tag: "paragraph", text: `Page ${pageNumber}` }];
        },
      });
      return page;
    };

    const page1Text = "A".repeat(40_000);
    const page2Text = "B".repeat(30_000);
    const formatted = formatSarvamResultsMarkdown({
      documents: [
        {
          pages: [
            {
              page_number: 1,
              blocks: [{ reading_order: 1, layout_tag: "paragraph", text: page1Text }],
            },
            {
              page_number: 2,
              blocks: [{ reading_order: 1, layout_tag: "paragraph", text: page2Text }],
            },
            makeLazyPage(3),
            makeLazyPage(4),
            makeLazyPage(5),
          ],
        },
      ],
    });

    expect(formatted.truncated).toBe(true);
    expect(formatted.markdown.length).toBeLessThanOrEqual(DOC_INTEL_LIMITS.maxExtractedChars);
    expect(formatted.pageCount).toBe(5);
    expect(skippedPagesRead).toBe(0);

    // Also verify early-stop on root.pages fallback payloads
    let rootSkippedRead = 0;
    const lazyRootPage: Record<string, unknown> = { page_number: 3 };
    Object.defineProperty(lazyRootPage, "blocks", {
      enumerable: true,
      get(): unknown[] {
        rootSkippedRead += 1;
        return [{ reading_order: 1, layout_tag: "paragraph", text: "Unreached" }];
      },
    });

    const rootFormatted = formatSarvamResultsMarkdown({
      pages: [
        { page_number: 1, blocks: [{ reading_order: 1, layout_tag: "paragraph", text: page1Text }] },
        { page_number: 2, blocks: [{ reading_order: 1, layout_tag: "paragraph", text: page2Text }] },
        lazyRootPage,
      ],
    });

    expect(rootFormatted.truncated).toBe(true);
    expect(rootFormatted.markdown.length).toBeLessThanOrEqual(DOC_INTEL_LIMITS.maxExtractedChars);
    expect(rootFormatted.pageCount).toBe(3);
    expect(rootSkippedRead).toBe(0);
  });
});

describe("Azure Document Intelligence adapter", () => {
  it("submits raw binary Blob payload with validated Content-Type and rejects mismatched Operation-Location origin", async () => {
    const okFetch = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe(
        "https://contoso.cognitiveservices.azure.com/documentintelligence/documentModels/prebuilt-layout:analyze?api-version=2024-11-30&outputContentFormat=markdown",
      );
      const headers = new Headers(init?.headers);
      expect(headers.get("Ocp-Apim-Subscription-Key")).toBe("azure_secret_key_123");
      expect(headers.get("Content-Type")).toBe("application/pdf");
      expect(headers.get("Accept")).toBe("application/json");
      expect(init?.body).toBe(PDF_BLOB);
      return new Response(null, {
        status: 202,
        headers: {
          "Operation-Location":
            "https://contoso.cognitiveservices.azure.com/documentintelligence/documentModels/prebuilt-layout/analyzeResults/res_abc1234567?api-version=2024-11-30",
        },
      });
    });

    const submitted = await submitAzureDocJob(
      {
        endpoint: "https://contoso.cognitiveservices.azure.com/",
        apiKey: "azure_secret_key_123",
      },
      {
        file: PDF_BLOB,
        safeFilename: "doc-test.pdf",
        mimeType: "application/pdf",
        language: "en-IN",
      },
      okFetch,
    );
    expect(submitted).toEqual({ provider: "azure", jobId: "res_abc1234567", status: "running" });

    const hijackFetch = vi.fn<typeof fetch>(async () => {
      return new Response(null, {
        status: 202,
        headers: {
          "Operation-Location":
            "https://evil.example.com/documentintelligence/documentModels/prebuilt-layout/analyzeResults/res_abc1234567?api-version=2024-11-30",
        },
      });
    });
    await expect(
      submitAzureDocJob(
        {
          endpoint: "https://contoso.cognitiveservices.azure.com",
          apiKey: "azure_secret_key_123",
        },
        {
          file: PDF_BLOB,
          safeFilename: "doc-test.pdf",
          mimeType: "application/pdf",
          language: "en-IN",
        },
        hijackFetch,
      ),
    ).rejects.toThrow(/origin mismatch/i);
  });

  it("rejects oversized Azure poll JSON responses", async () => {
    const oversizedFetch = vi.fn<typeof fetch>(async () =>
      new Response("{}", {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(10 * 1024 * 1024),
        },
      }),
    );

    await expect(
      pollAzureDocJob(
        {
          endpoint: "https://contoso.cognitiveservices.azure.com",
          apiKey: "azure_secret_key_123",
        },
        "res_abc1234567",
        oversizedFetch,
      ),
    ).rejects.toThrow(/exceeds/i);
  });

  it("polls succeeded Azure analyzeResult markdown content", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          status: "succeeded",
          analyzeResult: {
            content: "# Invoice\n\nTotal: 42",
            pages: [{ pageNumber: 1 }],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const poll = await pollAzureDocJob(
      {
        endpoint: "https://contoso.cognitiveservices.azure.com",
        apiKey: "azure_secret_key_123",
      },
      "res_abc1234567",
      fetchMock,
    );
    expect(poll).toEqual({
      provider: "azure",
      jobId: "res_abc1234567",
      status: "succeeded",
      extractedMarkdown: "# Invoice\n\nTotal: 42",
      pageCount: 1,
      truncated: false,
    });
  });

  it("rejects Azure poll responses above 2 MiB (Content-Length and chunked) with ResponseSizeLimitError and cancels streams early", async () => {
    const TWO_MIB = 2 * 1024 * 1024;
    let headerCanceled = false;
    const headerStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{}"));
      },
      cancel() {
        headerCanceled = true;
      },
    });

    const headerOverflowFetch = vi.fn<typeof fetch>(async () =>
      new Response(headerStream, {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(TWO_MIB + 1),
        },
      }),
    );

    await expect(
      pollAzureDocJob(
        {
          endpoint: "https://contoso.cognitiveservices.azure.com",
          apiKey: "azure_secret_key_123",
        },
        "res_2mib_hdr1",
        headerOverflowFetch,
      ),
    ).rejects.toBeInstanceOf(ResponseSizeLimitError);
    expect(headerCanceled).toBe(true);

    let chunkedCanceled = false;
    let chunksEmitted = 0;
    const chunkSize = 512 * 1024;
    const chunkedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksEmitted += 1;
        if (chunksEmitted > 10) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(chunkSize).fill(66));
      },
      cancel() {
        chunkedCanceled = true;
      },
    });

    const chunkedOverflowFetch = vi.fn<typeof fetch>(async () =>
      new Response(chunkedStream, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await expect(
      pollAzureDocJob(
        {
          endpoint: "https://contoso.cognitiveservices.azure.com",
          apiKey: "azure_secret_key_123",
        },
        "res_2mib_chk1",
        chunkedOverflowFetch,
      ),
    ).rejects.toBeInstanceOf(ResponseSizeLimitError);
    expect(chunkedCanceled).toBe(true);
    expect(chunksEmitted).toBeLessThan(10);
  });
});
