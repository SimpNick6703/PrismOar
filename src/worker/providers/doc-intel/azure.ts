import { parseRecord, parseString } from "../../../shared/runtime-guards.js";
import { readBoundedResponseJson, safeFetch } from "../../outbound-fetch.js";
import { assertSafeHttpsUrl } from "../../security.js";
import {
  boundExtractedMarkdown,
  type DocIntelPollResult,
  type DocIntelSubmitInput,
  type DocIntelSubmitResult,
} from "./types.js";

const AZURE_API_VERSION = "2024-11-30";
const SUBMIT_TIMEOUT_MS = 30_000;
const POLL_TIMEOUT_MS = 15_000;
const MAX_AZURE_POLL_RESPONSE_BYTES = 2 * 1024 * 1024;
const RESULT_ID_RE = /\/analyzeResults\/([A-Za-z0-9_-]{8,128})(?:\?|$)/;

export interface AzureDocIntelConfig {
  readonly endpoint: string;
  readonly apiKey: string;
  readonly timeoutMs?: number | undefined;
}

function buildAzureOrigin(endpoint: string): string {
  return assertSafeHttpsUrl(endpoint.trim()).origin;
}

/**
 * Submits a transient document layout analysis job to Azure Document Intelligence
 * (`prebuilt-layout`, API `2024-11-30`, `outputContentFormat=markdown`) via BYOK credentials
 * using raw binary upload with the magic-byte validated Content-Type.
 */
export async function submitAzureDocJob(
  config: AzureDocIntelConfig,
  input: DocIntelSubmitInput,
  fetchImpl: typeof fetch = fetch,
): Promise<DocIntelSubmitResult> {
  const origin = buildAzureOrigin(config.endpoint);
  const analyzeUrl = `${origin}/documentintelligence/documentModels/prebuilt-layout:analyze?api-version=${AZURE_API_VERSION}&outputContentFormat=markdown`;

  return safeFetch(
    analyzeUrl,
    {
      method: "POST",
      headers: {
        "Ocp-Apim-Subscription-Key": config.apiKey,
        "Content-Type": input.mimeType,
        Accept: "application/json",
      },
      body: input.file,
      timeoutMs: config.timeoutMs ?? SUBMIT_TIMEOUT_MS,
      fetchImpl,
    },
    async (response): Promise<DocIntelSubmitResult> => {
      if (response.status !== 202 && !response.ok) {
        throw new Error(`Azure Doc AI submit failed with status ${response.status}.`);
      }
      const opLocation = response.headers.get("Operation-Location") ?? "";
      if (opLocation.length === 0) {
        throw new Error("Azure Doc AI response missing Operation-Location header.");
      }
      const parsedOp = assertSafeHttpsUrl(opLocation);
      if (parsedOp.origin !== origin) {
        throw new Error("Azure Doc AI Operation-Location origin mismatch.");
      }
      const match = RESULT_ID_RE.exec(parsedOp.pathname);
      const jobId = match?.[1] ?? "";
      if (jobId.length === 0) {
        throw new Error("Azure Doc AI Operation-Location missing valid result ID.");
      }
      return {
        provider: "azure",
        jobId,
        status: "running",
      };
    },
  );
}

/**
 * Polls an Azure Document Intelligence `analyzeResults` endpoint once (no loop).
 */
export async function pollAzureDocJob(
  config: AzureDocIntelConfig,
  jobId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<DocIntelPollResult> {
  const origin = buildAzureOrigin(config.endpoint);
  const resultUrl = `${origin}/documentintelligence/documentModels/prebuilt-layout/analyzeResults/${encodeURIComponent(jobId)}?api-version=${AZURE_API_VERSION}`;

  return safeFetch(
    resultUrl,
    {
      method: "GET",
      headers: {
        "Ocp-Apim-Subscription-Key": config.apiKey,
        Accept: "application/json",
      },
      timeoutMs: config.timeoutMs ?? POLL_TIMEOUT_MS,
      fetchImpl,
    },
    async (response): Promise<DocIntelPollResult> => {
      if (!response.ok) {
        throw new Error(`Azure Doc AI poll failed with status ${response.status}.`);
      }
      const raw = await readBoundedResponseJson(response, MAX_AZURE_POLL_RESPONSE_BYTES);
      const root = parseRecord(raw);
      const statusRaw = (parseString(root?.["status"]) ?? "running").toLowerCase();
      if (statusRaw === "failed") {
        return {
          provider: "azure",
          jobId,
          status: "failed",
          errorMessage: "Azure Document Intelligence could not process this document.",
        };
      }
      if (statusRaw !== "succeeded") {
        return {
          provider: "azure",
          jobId,
          status: statusRaw === "notstarted" ? "pending" : "running",
        };
      }
      const analyzeResult = parseRecord(root?.["analyzeResult"]);
      const content = parseString(analyzeResult?.["content"]) ?? "";
      const pages = Array.isArray(analyzeResult?.["pages"]) ? analyzeResult["pages"].length : 0;
      const bounded = boundExtractedMarkdown(content);
      return {
        provider: "azure",
        jobId,
        status: "succeeded",
        extractedMarkdown: bounded.markdown,
        pageCount: pages,
        truncated: bounded.truncated,
      };
    },
  );
}
