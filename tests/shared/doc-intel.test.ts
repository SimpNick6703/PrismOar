import { describe, expect, it } from "vitest";
import {
  DOC_INTEL_LANGUAGES,
  TTS_LANGUAGES,
} from "../../src/client/doc-intel-languages.js";
import {
  DOC_INTEL_LANGUAGE_CODES,
  DOC_INTEL_LIMITS,
  TTS_LANGUAGE_CODES,
  detectDocMagicMime,
  extractLowerExtension,
  isSupportedDocIntelLanguage,
  isSupportedTtsLanguage,
  isValidDocIntelJobId,
  validateDocUpload,
} from "../../src/shared/doc-intel.js";

const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const SVG_BYTES = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'></svg>");
const ZIP_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);

describe("Document Intelligence language catalog", () => {
  it("includes English and all 22 scheduled Indian BCP-47 languages", () => {
    expect(DOC_INTEL_LANGUAGES.length).toBe(23);
    expect(isSupportedDocIntelLanguage("en-IN")).toBe(true);
    expect(isSupportedDocIntelLanguage("hi-IN")).toBe(true);
    expect(isSupportedDocIntelLanguage("ta-IN")).toBe(true);
    expect(isSupportedDocIntelLanguage("te-IN")).toBe(true);
    expect(isSupportedDocIntelLanguage("bn-IN")).toBe(true);
    expect(isSupportedDocIntelLanguage("od-IN")).toBe(true);
    expect(isSupportedDocIntelLanguage("brx-IN")).toBe(true);
    expect(isSupportedDocIntelLanguage("sat-IN")).toBe(true);
    expect(isSupportedDocIntelLanguage("xx-ZZ")).toBe(false);
    expect(TTS_LANGUAGES.length).toBe(11);
    expect(isSupportedTtsLanguage("en-IN")).toBe(true);
    expect(isSupportedTtsLanguage("hi-IN")).toBe(true);
    expect(isSupportedTtsLanguage("pa-IN")).toBe(true);
    expect(isSupportedTtsLanguage("as-IN")).toBe(false);
    expect(isSupportedTtsLanguage("ur-IN")).toBe(false);
    expect(isSupportedTtsLanguage("xx-ZZ")).toBe(false);
  });

  it("keeps client language metadata in exact 1-to-1 parity with shared BCP-47 code arrays", () => {
    const clientDocCodes = DOC_INTEL_LANGUAGES.map((lang) => lang.code);
    const clientTtsCodes = TTS_LANGUAGES.map((lang) => lang.code);

    expect(clientDocCodes).toEqual(DOC_INTEL_LANGUAGE_CODES);
    expect(clientTtsCodes).toEqual(TTS_LANGUAGE_CODES);
    expect(new Set(DOC_INTEL_LANGUAGE_CODES).size).toBe(DOC_INTEL_LANGUAGE_CODES.length);
    expect(new Set(TTS_LANGUAGE_CODES).size).toBe(TTS_LANGUAGE_CODES.length);

    for (const code of DOC_INTEL_LANGUAGE_CODES) {
      expect(isSupportedDocIntelLanguage(code)).toBe(true);
    }
    for (const code of TTS_LANGUAGE_CODES) {
      expect(isSupportedTtsLanguage(code)).toBe(true);
    }
  });
});

describe("Document Intelligence magic-byte and limit checks", () => {
  it("detects valid PDF, PNG, and JPEG magic headers and rejects spoofed binaries", () => {
    expect(detectDocMagicMime(PDF_BYTES)).toBe("application/pdf");
    expect(detectDocMagicMime(PNG_BYTES)).toBe("image/png");
    expect(detectDocMagicMime(JPEG_BYTES)).toBe("image/jpeg");
    expect(detectDocMagicMime(SVG_BYTES)).toBeNull();
    expect(detectDocMagicMime(ZIP_BYTES)).toBeNull();
    expect(detectDocMagicMime(new Uint8Array())).toBeNull();
  });

  it("extracts lowercased extension safely across POSIX and Windows path separators", () => {
    expect(extractLowerExtension("..\\notes\\Scan.PDF")).toBe(".pdf");
    expect(extractLowerExtension("/tmp/photo.Jpeg")).toBe(".jpeg");
    expect(extractLowerExtension(".hidden")).toBe("");
    expect(extractLowerExtension("noext")).toBe("");
  });

  it("enforces Workers Free 100 MB ceiling, 20 MB Sarvam limit, 10 MB Azure inline-RAM guard, and magic bytes", () => {
    expect(DOC_INTEL_LIMITS.maxWorkerPayloadBytes).toBe(100 * 1024 * 1024);
    expect(DOC_INTEL_LIMITS.maxInlineRamBytes).toBe(28 * 1024 * 1024);
    expect(DOC_INTEL_LIMITS.maxFileBytesSarvam).toBe(20 * 1024 * 1024);
    expect(DOC_INTEL_LIMITS.maxFileBytesAzure).toBe(10 * 1024 * 1024);

    expect(
      validateDocUpload({
        filename: "notes.pdf",
        declaredMime: "application/pdf",
        sizeBytes: 20 * 1024 * 1024,
        headerBytes: PDF_BYTES,
        provider: "sarvam",
      }),
    ).toEqual({ ok: true, mime: "application/pdf", extension: "pdf" });

    const tooLargeSarvam = validateDocUpload({
      filename: "notes.pdf",
      declaredMime: "application/pdf",
      sizeBytes: 20 * 1024 * 1024 + 1,
      headerBytes: PDF_BYTES,
      provider: "sarvam",
    });
    expect(tooLargeSarvam.ok).toBe(false);
    if (!tooLargeSarvam.ok) expect(tooLargeSarvam.status).toBe(413);

    const tooLargeAzure = validateDocUpload({
      filename: "notes.pdf",
      declaredMime: "application/pdf",
      sizeBytes: 10 * 1024 * 1024 + 1,
      headerBytes: PDF_BYTES,
      provider: "azure",
    });
    expect(tooLargeAzure.ok).toBe(false);
    if (!tooLargeAzure.ok) expect(tooLargeAzure.status).toBe(413);

    const spoofed = validateDocUpload({
      filename: "notes.pdf",
      declaredMime: "application/pdf",
      sizeBytes: 128,
      headerBytes: SVG_BYTES,
      provider: "sarvam",
    });
    expect(spoofed.ok).toBe(false);
    if (!spoofed.ok) expect(spoofed.status).toBe(415);

    const mismatch = validateDocUpload({
      filename: "notes.png",
      declaredMime: "image/png",
      sizeBytes: 128,
      headerBytes: PDF_BYTES,
      provider: "sarvam",
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.status).toBe(415);

    const empty = validateDocUpload({
      filename: "notes.pdf",
      declaredMime: "application/pdf",
      sizeBytes: 0,
      headerBytes: new Uint8Array(),
      provider: "sarvam",
    });
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.status).toBe(400);
  });

  it("validates Document Intelligence job IDs against length, charset, path traversal, and control chars", () => {
    expect(isValidDocIntelJobId("ab12_3-4")).toBe(true);
    expect(isValidDocIntelJobId("a".repeat(128))).toBe(true);

    expect(isValidDocIntelJobId("")).toBe(false);
    expect(isValidDocIntelJobId("ab12345")).toBe(false);
    expect(isValidDocIntelJobId("a".repeat(129))).toBe(false);

    for (const unsafeId of [
      "../etc/passwd",
      "job_1234/../other",
      "job/12345678",
      "job\\12345678",
      "job_1234\n",
      "job_1234\r\n",
      "job_1234\x00",
      "job_1234\t56",
      "job 123456",
      "job.123456",
    ]) {
      expect(isValidDocIntelJobId(unsafeId), `expected "${unsafeId}" to be rejected`).toBe(false);
    }
  });
});
