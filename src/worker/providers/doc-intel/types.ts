import {
  DOC_INTEL_LIMITS,
  type DetectedDocMime,
  type DocIntelProviderId,
} from "../../../shared/doc-intel.js";

export type DocIntelJobStatus = "pending" | "running" | "succeeded" | "failed";

export interface DocIntelSubmitInput {
  readonly fileBytes: Uint8Array;
  readonly safeFilename: string;
  readonly mimeType: DetectedDocMime;
  readonly language: string;
}

export interface DocIntelSubmitResult {
  readonly provider: DocIntelProviderId;
  readonly jobId: string;
  readonly status: DocIntelJobStatus;
}

export interface DocIntelPollResult {
  readonly provider: DocIntelProviderId;
  readonly jobId: string;
  readonly status: DocIntelJobStatus;
  readonly extractedMarkdown?: string | undefined;
  readonly pageCount?: number | undefined;
  readonly truncated?: boolean | undefined;
  readonly errorMessage?: string | undefined;
}

/**
 * Normalizes extracted text into bounded Markdown capped at maxExtractedChars.
 */
export function boundExtractedMarkdown(raw: string): {
  readonly markdown: string;
  readonly truncated: boolean;
} {
  const cleaned = raw.replace(/\0/g, "").trim();
  if (cleaned.length <= DOC_INTEL_LIMITS.maxExtractedChars) {
    return { markdown: cleaned, truncated: false };
  }
  return {
    markdown: cleaned.slice(0, DOC_INTEL_LIMITS.maxExtractedChars).trimEnd(),
    truncated: true,
  };
}
