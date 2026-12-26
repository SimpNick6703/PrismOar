import { describe, expect, it, vi } from "vitest";
import {
  encodeBytesToBase64Chunked,
  pollAzureDocJob,
  submitAzureDocJob,
} from "../../src/worker/providers/doc-intel/azure.js";
import {
  formatSarvamResultsMarkdown,
  pollSarvamDocJob,
  submitSarvamDocJob,
} from "../../src/worker/providers/doc-intel/sarvam.js";

const PDF_SAMPLE = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]);

describe("Sarvam Document AI adapter", () => {
  it("submits multipart/form-data with api-subscription-key, BCP-47 language, and output_format=json", async () => {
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
      return new Response(JSON.stringify({ job_id: "job_12345678", status: "pending" }), {
        status: 202,
        headers: { "Content-Type": "application/json" },
      });
    });

    const result = await submitSarvamDocJob(
      { apiKey: "sk_sarvam_test_123456" },
      {
        fileBytes: PDF_SAMPLE,
        safeFilename: "doc-safe-id.pdf",
        mimeType: "application/pdf",
        language: "hi-IN",
      },
      fetchMock,
    );
    expect(result).toEqual({ provider: "sarvam", jobId: "job_12345678", status: "pending" });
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
});

describe("Azure Document Intelligence adapter", () => {
  it("encodes bytes into valid chunked RFC 4648 base64 across multiple 32 KiB chunks", () => {
    const large = new Uint8Array(70_000);
    for (let i = 0; i < large.length; i += 1) {
      large[i] = i % 256;
    }
    const encoded = encodeBytesToBase64Chunked(large);
    const decoded = Buffer.from(encoded, "base64");
    expect(decoded.byteLength).toBe(large.byteLength);
    expect(decoded[69_999]).toBe(large[69_999]);
  });

  it("submits base64Source markdown layout analysis and rejects mismatched Operation-Location origin", async () => {
    const okFetch = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe(
        "https://contoso.cognitiveservices.azure.com/documentintelligence/documentModels/prebuilt-layout:analyze?api-version=2024-11-30&outputContentFormat=markdown",
      );
      const headers = new Headers(init?.headers);
      expect(headers.get("Ocp-Apim-Subscription-Key")).toBe("azure_secret_key_123");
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
        fileBytes: PDF_SAMPLE,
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
          fileBytes: PDF_SAMPLE,
          safeFilename: "doc-test.pdf",
          mimeType: "application/pdf",
          language: "en-IN",
        },
        hijackFetch,
      ),
    ).rejects.toThrow(/origin mismatch/i);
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
});
