/**
 * Shared Document Intelligence constants, Indian + English BCP-47 languages,
 * upload limits (aligned with Cloudflare Workers Free 100 MB body cap, 21 MiB
 * streaming multipart cap, and 10-20 MB per-file caps), and magic-byte validation.
 */

export const DOC_INTEL_LANGUAGE_CODES: readonly string[] = [
  "en-IN",
  "hi-IN",
  "bn-IN",
  "ta-IN",
  "te-IN",
  "mr-IN",
  "gu-IN",
  "kn-IN",
  "ml-IN",
  "od-IN",
  "pa-IN",
  "as-IN",
  "ur-IN",
  "ne-IN",
  "sa-IN",
  "kok-IN",
  "mai-IN",
  "mni-IN",
  "brx-IN",
  "doi-IN",
  "ks-IN",
  "sat-IN",
  "sd-IN",
];

export const TTS_LANGUAGE_CODES: readonly string[] = [
  "en-IN",
  "hi-IN",
  "bn-IN",
  "ta-IN",
  "te-IN",
  "mr-IN",
  "gu-IN",
  "kn-IN",
  "ml-IN",
  "od-IN",
  "pa-IN",
];

const DOC_INTEL_LANGUAGE_SET = new Set<string>(DOC_INTEL_LANGUAGE_CODES);
const TTS_LANGUAGE_SET = new Set<string>(TTS_LANGUAGE_CODES);

export function isSupportedDocIntelLanguage(code: string): boolean {
  return DOC_INTEL_LANGUAGE_SET.has(code);
}

export function isSupportedTtsLanguage(code: string): boolean {
  return TTS_LANGUAGE_SET.has(code);
}

export type DocIntelProviderId = "sarvam" | "azure";

export const DOC_INTEL_LIMITS = {
  /** Cloudflare Workers Free HTTP request body limit (100 MB). */
  maxWorkerPayloadBytes: 100 * 1024 * 1024,
  /** Streaming multipart request body ceiling (20 MiB Sarvam file + 1 MiB framing overhead). */
  maxMultipartPayloadBytes: 21 * 1024 * 1024,
  /** Combined raw-file budget aligned with multipart handling headroom. */
  maxFilesPerRequest: 1,
  /** Per-file cap for Sarvam multipart upload (20 MB). */
  maxFileBytesSarvam: 20 * 1024 * 1024,
  /** Per-file cap for Azure Document Intelligence binary upload (10 MB). */
  maxFileBytesAzure: 10 * 1024 * 1024,
  /** Inline isolate memory guard protecting 128 MB Workers Free RAM. */
  maxInlineRamBytes: 28 * 1024 * 1024,
  /** Maximum characters returned from extracted document Markdown. */
  maxExtractedChars: 64_000,
  /** Maximum characters accepted in turn attachmentContext. */
  maxAttachmentContextChars: 64_000,
  /** Maximum pages per Sarvam Document AI Parse API request. */
  maxPagesSarvam: 20,
  /** Maximum allowed safe job ID length. */
  maxJobIdLength: 128,
} as const;

const PDF_PAGE_TYPE_RE = /\/Type\s*\/Page(?![sA-Za-z0-9])/g;
const PDF_ENCRYPT_RE = /\/Encrypt\b/;
const PDF_OBJ_STM_RE = /\/Type\s*\/ObjStm\b/;

/**
 * Best-effort page count estimator for uncompressed PDF byte buffers.
 * Returns `null` when encrypted or using compressed object streams so callers
 * can fall back to `pdf-lib` or upstream validation without false rejections.
 */
export function estimatePdfPageCount(bytes: Uint8Array): number | null {
  if (detectDocMagicMime(bytes) !== "application/pdf") {
    return null;
  }
  const text = new TextDecoder("latin1").decode(bytes);
  if (PDF_ENCRYPT_RE.test(text) || PDF_OBJ_STM_RE.test(text)) {
    return null;
  }
  const matches = text.match(PDF_PAGE_TYPE_RE);
  if (matches === null || matches.length === 0) {
    return null;
  }
  return matches.length;
}

export const SAFE_DOC_INTEL_JOB_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * Validates that a Document Intelligence job identifier conforms to the shared
 * safe identifier contract used across submit and poll endpoints.
 */
export function isValidDocIntelJobId(jobId: string): boolean {
  return SAFE_DOC_INTEL_JOB_ID_RE.test(jobId);
}

export const ALLOWED_DOC_EXTENSIONS: readonly string[] = [".pdf", ".png", ".jpg", ".jpeg"];
export const ALLOWED_DOC_MIME_TYPES: readonly string[] = [
  "application/pdf",
  "image/png",
  "image/jpeg",
];

const PDF_MAGIC = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]); // %PDF-
const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = new Uint8Array([0xff, 0xd8, 0xff]);

export type DetectedDocMime = "application/pdf" | "image/png" | "image/jpeg";

function matchesPrefix(bytes: Uint8Array, prefix: Uint8Array): boolean {
  if (bytes.byteLength < prefix.byteLength) {
    return false;
  }
  for (let i = 0; i < prefix.byteLength; i += 1) {
    if (bytes[i] !== prefix[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Detects an allowlisted document MIME type strictly from header magic bytes.
 * Returns null for unsupported, empty, or spoofed payloads (e.g., SVG/HTML/ZIP/EXE).
 */
export function detectDocMagicMime(headerBytes: Uint8Array): DetectedDocMime | null {
  if (matchesPrefix(headerBytes, PDF_MAGIC)) {
    return "application/pdf";
  }
  if (matchesPrefix(headerBytes, PNG_MAGIC)) {
    return "image/png";
  }
  if (matchesPrefix(headerBytes, JPEG_MAGIC)) {
    return "image/jpeg";
  }
  return null;
}

export function maxFileBytesForProvider(provider: DocIntelProviderId): number {
  return provider === "azure"
    ? DOC_INTEL_LIMITS.maxFileBytesAzure
    : DOC_INTEL_LIMITS.maxFileBytesSarvam;
}

export function extensionForDocMime(mime: DetectedDocMime): "pdf" | "png" | "jpg" {
  if (mime === "application/pdf") return "pdf";
  if (mime === "image/png") return "png";
  return "jpg";
}

export function extractLowerExtension(filename: string): string {
  const base = filename.split(/[/\\]/).pop() ?? "";
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0) {
    return "";
  }
  return base.slice(dotIdx).toLowerCase();
}

export interface DocValidationResult {
  readonly ok: true;
  readonly mime: DetectedDocMime;
  readonly extension: "pdf" | "png" | "jpg";
}

export interface DocValidationError {
  readonly ok: false;
  readonly code: "EMPTY_FILE" | "FILE_TOO_LARGE" | "UNSUPPORTED_FILE_TYPE";
  readonly status: 400 | 413 | 415;
  readonly message: string;
}

/**
 * Validates file extension, optional declared MIME type, provider byte limit,
 * and header magic bytes against the strict Document AI allowlist.
 */
export function validateDocUpload(params: {
  readonly filename: string;
  readonly declaredMime: string;
  readonly sizeBytes: number;
  readonly headerBytes: Uint8Array;
  readonly provider: DocIntelProviderId;
}): DocValidationResult | DocValidationError {
  if (!Number.isFinite(params.sizeBytes) || params.sizeBytes <= 0) {
    return {
      ok: false,
      code: "EMPTY_FILE",
      status: 400,
      message: "Uploaded document is empty.",
    };
  }

  const maxBytes = maxFileBytesForProvider(params.provider);
  if (params.sizeBytes > maxBytes) {
    const maxMb = Math.floor(maxBytes / (1024 * 1024));
    return {
      ok: false,
      code: "FILE_TOO_LARGE",
      status: 413,
      message:
        params.provider === "azure"
          ? `File exceeds the ${maxMb} MB Azure per-file limit.`
          : `File exceeds the ${maxMb} MB per-file limit.`,
    };
  }

  const ext = extractLowerExtension(params.filename);
  if (!ALLOWED_DOC_EXTENSIONS.includes(ext)) {
    return {
      ok: false,
      code: "UNSUPPORTED_FILE_TYPE",
      status: 415,
      message: "Only .pdf, .png, .jpg, and .jpeg documents are allowed.",
    };
  }

  const mime = detectDocMagicMime(params.headerBytes);
  if (mime === null) {
    return {
      ok: false,
      code: "UNSUPPORTED_FILE_TYPE",
      status: 415,
      message: "File content does not match a valid PDF, PNG, or JPEG header.",
    };
  }

  const declared = params.declaredMime.split(";")[0]?.trim().toLowerCase() ?? "";
  if (declared.length > 0 && declared !== "application/octet-stream" && declared !== mime) {
    return {
      ok: false,
      code: "UNSUPPORTED_FILE_TYPE",
      status: 415,
      message: "Declared file MIME type does not match its binary header.",
    };
  }

  const expectedExt = extensionForDocMime(mime);
  const extMatches =
    (expectedExt === "jpg" && (ext === ".jpg" || ext === ".jpeg")) || ext === `.${expectedExt}`;
  if (!extMatches) {
    return {
      ok: false,
      code: "UNSUPPORTED_FILE_TYPE",
      status: 415,
      message: "File extension does not match its binary header.",
    };
  }

  return { ok: true, mime, extension: expectedExt };
}
