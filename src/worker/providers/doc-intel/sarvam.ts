import { DOC_INTEL_LIMITS, isValidDocIntelJobId } from "../../../shared/doc-intel.js";
import { parseFiniteNumber, parseRecord, parseString } from "../../../shared/runtime-guards.js";
import { readBoundedResponseJson, safeFetch } from "../../outbound-fetch.js";
import { buildEndpointUrl } from "../ai/openai-compat.js";
import {
  boundExtractedMarkdown,
  type DocIntelJobStatus,
  type DocIntelPollResult,
  type DocIntelSubmitInput,
  type DocIntelSubmitResult,
} from "./types.js";

export const DEFAULT_SARVAM_DOC_AI_BASE_URL = "https://api.sarvam.ai";
const SUBMIT_TIMEOUT_MS = 30_000;
const POLL_TIMEOUT_MS = 15_000;
const MAX_SARVAM_SUBMIT_RESPONSE_BYTES = 64 * 1024;
const MAX_SARVAM_STATUS_RESPONSE_BYTES = 64 * 1024;
const MAX_SARVAM_RESULTS_RESPONSE_BYTES = 2 * 1024 * 1024;
const SARVAM_PAGE_SEPARATOR = "\n\n---\n\n";

export interface SarvamDocIntelConfig {
  readonly baseUrl?: string | undefined;
  readonly apiKey: string;
  readonly timeoutMs?: number | undefined;
}

function normalizeSarvamJobState(rawState: string): DocIntelJobStatus {
  const lower = rawState.trim().toLowerCase();
  if (lower === "completed" || lower === "partially_completed") {
    return "succeeded";
  }
  if (lower === "failed" || lower === "rejected" || lower === "cancelled") {
    return "failed";
  }
  if (lower === "pending" || lower === "accepted") {
    return "pending";
  }
  return "running";
}

function extractBlocksFromPage(pageRec: Record<string, unknown>): string[] {
  const rawBlocks = pageRec["blocks"];
  if (!Array.isArray(rawBlocks)) {
    return [];
  }
  const sortable: Array<{ readonly order: number; readonly text: string; readonly tag: string }> = [];
  for (let i = 0; i < rawBlocks.length; i += 1) {
    const blockRec = parseRecord(rawBlocks[i]);
    if (blockRec === null) {
      continue;
    }
    const text = parseString(blockRec["text"])?.trim() ?? "";
    if (text.length === 0) {
      continue;
    }
    const order = parseFiniteNumber(blockRec["reading_order"]) ?? i;
    const tag = (parseString(blockRec["layout_tag"]) ?? "").toLowerCase();
    sortable.push({ order, text, tag });
  }
  sortable.sort((a, b) => a.order - b.order);
  return sortable.map((b) =>
    b.tag.includes("heading") || b.tag === "title" ? `## ${b.text}` : b.text,
  );
}

/**
 * Formats a Sarvam Document AI `/results` JSON payload into clean Markdown.
 */
export function formatSarvamResultsMarkdown(payload: unknown): {
  readonly markdown: string;
  readonly pageCount: number;
  readonly truncated: boolean;
} {
  const root = parseRecord(payload);
  if (root === null) {
    return { markdown: "", pageCount: 0, truncated: false };
  }

  const sections: string[] = [];
  let pageCount = 0;
  let collectedChars = 0;

  const processPage = (page: unknown): void => {
    const pageRec = parseRecord(page);
    if (pageRec === null) {
      return;
    }
    pageCount += 1;
    if (collectedChars > DOC_INTEL_LIMITS.maxExtractedChars) {
      return;
    }
    const lines = extractBlocksFromPage(pageRec);
    if (lines.length === 0) {
      return;
    }
    const section = lines.join("\n\n").replace(/\0/g, "").trim();
    if (section.length === 0) {
      return;
    }
    if (sections.length > 0) {
      collectedChars += SARVAM_PAGE_SEPARATOR.length;
    }
    sections.push(section);
    collectedChars += section.length;
  };

  const docs = Array.isArray(root["documents"]) ? root["documents"] : [];
  for (const doc of docs) {
    const docRec = parseRecord(doc);
    const pages = docRec !== null && Array.isArray(docRec["pages"]) ? docRec["pages"] : [];
    for (const page of pages) {
      processPage(page);
    }
  }

  if (sections.length === 0 && Array.isArray(root["pages"])) {
    pageCount = 0;
    collectedChars = 0;
    for (const page of root["pages"]) {
      processPage(page);
    }
  }

  if (sections.length === 0) {
    const fallbackText =
      parseString(root["markdown"]) ?? parseString(root["content"]) ?? parseString(root["text"]) ?? "";
    const bounded = boundExtractedMarkdown(fallbackText);
    return { markdown: bounded.markdown, pageCount, truncated: bounded.truncated };
  }

  const bounded = boundExtractedMarkdown(sections.join(SARVAM_PAGE_SEPARATOR));
  return { markdown: bounded.markdown, pageCount, truncated: bounded.truncated };
}

/**
 * Submits a transient document parse job to Sarvam Document AI (`POST /doc-ai/v1/job/parse`)
 * using multipart/form-data with explicit BCP-47 language and JSON structured output.
 */
export async function submitSarvamDocJob(
  config: SarvamDocIntelConfig,
  input: DocIntelSubmitInput,
  fetchImpl: typeof fetch = fetch,
): Promise<DocIntelSubmitResult> {
  const endpoint = buildEndpointUrl(
    config.baseUrl ?? DEFAULT_SARVAM_DOC_AI_BASE_URL,
    "/doc-ai/v1/job/parse",
  );
  const formData = new FormData();
  formData.append("file", input.file, input.safeFilename);
  formData.append("language", input.language);
  formData.append("output_format", "json");

  return safeFetch(
    endpoint,
    {
      method: "POST",
      headers: {
        "api-subscription-key": config.apiKey,
        Accept: "application/json",
      },
      body: formData,
      timeoutMs: config.timeoutMs ?? SUBMIT_TIMEOUT_MS,
      fetchImpl,
    },
    async (response): Promise<DocIntelSubmitResult> => {
      if (!response.ok) {
        throw new Error(`Sarvam Doc AI submit failed with status ${response.status}.`);
      }
      const raw = await readBoundedResponseJson(response, MAX_SARVAM_SUBMIT_RESPONSE_BYTES);
      const root = parseRecord(raw);
      const jobId = parseString(root?.["job_id"]) ?? "";
      if (!isValidDocIntelJobId(jobId)) {
        throw new Error("Sarvam Doc AI submit response returned an invalid job_id.");
      }
      const rawStatus =
        parseString(root?.["status"]) ?? parseString(root?.["job_state"]) ?? "pending";
      return {
        provider: "sarvam",
        jobId,
        status: normalizeSarvamJobState(rawStatus),
      };
    },
  );
}

/**
 * Polls a Sarvam Document AI job status once and fetches `/results` only after completion
 * (at most 2 outbound subrequests, zero unbounded Worker polling loops).
 */
export async function pollSarvamDocJob(
  config: SarvamDocIntelConfig,
  jobId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<DocIntelPollResult> {
  const baseUrl = config.baseUrl ?? DEFAULT_SARVAM_DOC_AI_BASE_URL;
  const statusUrl = buildEndpointUrl(
    baseUrl,
    `/doc-ai/v1/job/${encodeURIComponent(jobId)}/status`,
  );

  const statusInfo = await safeFetch(
    statusUrl,
    {
      method: "GET",
      headers: {
        "api-subscription-key": config.apiKey,
        Accept: "application/json",
      },
      timeoutMs: config.timeoutMs ?? POLL_TIMEOUT_MS,
      fetchImpl,
    },
    async (response): Promise<{ readonly status: DocIntelJobStatus; readonly pageCount: number }> => {
      if (!response.ok) {
        throw new Error(`Sarvam Doc AI status check failed with status ${response.status}.`);
      }
      const raw = await readBoundedResponseJson(response, MAX_SARVAM_STATUS_RESPONSE_BYTES);
      const root = parseRecord(raw);
      const rawState =
        parseString(root?.["status"]) ?? parseString(root?.["job_state"]) ?? "running";
      const usage = parseRecord(root?.["usage"]);
      const pageCount = parseFiniteNumber(usage?.["pages_total"]) ?? 0;
      return {
        status: normalizeSarvamJobState(rawState),
        pageCount,
      };
    },
  );

  if (statusInfo.status === "failed") {
    return {
      provider: "sarvam",
      jobId,
      status: "failed",
      pageCount: statusInfo.pageCount,
      errorMessage: "Sarvam Document AI could not process this document.",
    };
  }
  if (statusInfo.status !== "succeeded") {
    return {
      provider: "sarvam",
      jobId,
      status: statusInfo.status,
      pageCount: statusInfo.pageCount,
    };
  }

  const resultsUrl = buildEndpointUrl(
    baseUrl,
    `/doc-ai/v1/job/${encodeURIComponent(jobId)}/results`,
  );
  return safeFetch(
    resultsUrl,
    {
      method: "GET",
      headers: {
        "api-subscription-key": config.apiKey,
        Accept: "application/json",
      },
      timeoutMs: config.timeoutMs ?? POLL_TIMEOUT_MS,
      fetchImpl,
    },
    async (response): Promise<DocIntelPollResult> => {
      if (!response.ok) {
        throw new Error(`Sarvam Doc AI results fetch failed with status ${response.status}.`);
      }
      const raw = await readBoundedResponseJson(response, MAX_SARVAM_RESULTS_RESPONSE_BYTES);
      const formatted = formatSarvamResultsMarkdown(raw);
      return {
        provider: "sarvam",
        jobId,
        status: "succeeded",
        extractedMarkdown: formatted.markdown,
        pageCount: formatted.pageCount > 0 ? formatted.pageCount : statusInfo.pageCount,
        truncated: formatted.truncated,
      };
    },
  );
}
