import { useCallback, useEffect, useRef, useState } from "react";
import {
  DOC_INTEL_LIMITS,
  isSupportedDocIntelLanguage,
  validateDocUpload,
  type DocIntelProviderId,
} from "../../../shared/doc-intel.js";
import {
  parseBoolean,
  parseFiniteNumber,
  parseLiteral,
  parseRecord,
  parseString,
} from "../../../shared/runtime-guards.js";
import { apiFetch } from "../../api.js";
import { buildAzureDocHeaders } from "../../doc-intel-session.js";

const POLL_DELAYS_MS = [2_000, 3_000, 5_000, 8_000] as const;
const MAX_POLL_ATTEMPTS = 20;

const parseDocProvider = parseLiteral<DocIntelProviderId>("sarvam", "azure");
const parseDocStatus = parseLiteral<"pending" | "running" | "succeeded" | "failed">(
  "pending",
  "running",
  "succeeded",
  "failed",
);

export interface DocIntelSubmitData {
  readonly provider: DocIntelProviderId;
  readonly jobId: string;
  readonly language: string;
  readonly status: "pending" | "running" | "succeeded" | "failed";
  readonly fileSizeBytes: number;
  readonly maxExtractedChars: number;
}

export interface DocIntelPollData {
  readonly provider: DocIntelProviderId;
  readonly jobId: string;
  readonly status: "pending" | "running" | "succeeded" | "failed";
  readonly extractedMarkdown?: string | undefined;
  readonly pageCount?: number | undefined;
  readonly truncated?: boolean | undefined;
  readonly errorMessage?: string | undefined;
}

export function parseDocIntelSubmitResult(value: unknown): DocIntelSubmitData | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const provider = parseDocProvider(rec["provider"]);
  const jobId = parseString(rec["jobId"]);
  const language = parseString(rec["language"]);
  const status = parseDocStatus(rec["status"]);
  const fileSizeBytes = parseFiniteNumber(rec["fileSizeBytes"]);
  const maxExtractedChars = parseFiniteNumber(rec["maxExtractedChars"]);
  if (
    provider === null ||
    jobId === null ||
    language === null ||
    status === null ||
    fileSizeBytes === null ||
    maxExtractedChars === null
  ) {
    return null;
  }
  return { provider, jobId, language, status, fileSizeBytes, maxExtractedChars };
}

export function parseDocIntelPollResult(value: unknown): DocIntelPollData | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const provider = parseDocProvider(rec["provider"]);
  const jobId = parseString(rec["jobId"]);
  const status = parseDocStatus(rec["status"]);
  if (provider === null || jobId === null || status === null) {
    return null;
  }
  const extractedMarkdown = parseString(rec["extractedMarkdown"]) ?? undefined;
  const pageCount = parseFiniteNumber(rec["pageCount"]) ?? undefined;
  const truncated = parseBoolean(rec["truncated"]) ?? undefined;
  const errorMessage = parseString(rec["errorMessage"]) ?? undefined;
  return { provider, jobId, status, extractedMarkdown, pageCount, truncated, errorMessage };
}

export type DocIntelUiState =
  | { readonly kind: "idle" }
  | { readonly kind: "validating" }
  | {
      readonly kind: "polling";
      readonly provider: DocIntelProviderId;
      readonly jobId: string;
      readonly language: string;
      readonly attempt: number;
    }
  | {
      readonly kind: "completed";
      readonly provider: DocIntelProviderId;
      readonly jobId: string;
      readonly language: string;
      readonly markdown: string;
      readonly pageCount: number;
      readonly truncated: boolean;
    }
  | { readonly kind: "error"; readonly message: string };

/**
 * Manages client-side Document AI pre-validation (magic bytes + size caps),
 * job submission, and bounded exponential-backoff polling with cleanup on unmount.
 */
export function useDocIntel(): {
  readonly state: DocIntelUiState;
  readonly submitFile: (file: File, language: string, provider: DocIntelProviderId) => Promise<void>;
  readonly reset: () => void;
} {
  const [state, setState] = useState<DocIntelUiState>({ kind: "idle" });
  const abortRef = useRef<AbortController | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cleanup = useCallback((): void => {
    abortRef.current?.abort();
    abortRef.current = null;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const reset = useCallback((): void => {
    cleanup();
    setState({ kind: "idle" });
  }, [cleanup]);

  useEffect(() => cleanup, [cleanup]);

  const submitFile = useCallback(
    async (file: File, language: string, provider: DocIntelProviderId): Promise<void> => {
      cleanup();
      if (!isSupportedDocIntelLanguage(language)) {
        setState({ kind: "error", message: "Select a supported document language." });
        return;
      }
      if (file.size > DOC_INTEL_LIMITS.maxWorkerPayloadBytes) {
        setState({
          kind: "error",
          message: "File exceeds the 100 MB Cloudflare Workers upload limit.",
        });
        return;
      }

      setState({ kind: "validating" });
      const controller = new AbortController();
      abortRef.current = controller;

      try {
        const headerBytes = new Uint8Array(await file.slice(0, 8).arrayBuffer());
        if (controller.signal.aborted) {
          return;
        }
        const validation = validateDocUpload({
          filename: file.name,
          declaredMime: file.type,
          sizeBytes: file.size,
          headerBytes,
          provider,
        });
        if (!validation.ok) {
          setState({ kind: "error", message: validation.message });
          return;
        }

        const formData = new FormData();
        formData.append("file", file, file.name);
        formData.append("language", language);
        formData.append("provider", provider);

        const azureHeaders = provider === "azure" ? buildAzureDocHeaders() : {};
        const submitRes = await apiFetch("/api/doc-intel/jobs", parseDocIntelSubmitResult, {
          method: "POST",
          headers: azureHeaders,
          body: formData,
          signal: controller.signal,
        });

        if (controller.signal.aborted) {
          return;
        }
        if (!submitRes.ok || !submitRes.envelope?.data) {
          setState({
            kind: "error",
            message: submitRes.envelope?.message ?? "Document upload failed.",
          });
          return;
        }

        const submitted = submitRes.envelope.data;
        const pollLoop = async (attempt: number): Promise<void> => {
          if (controller.signal.aborted) {
            return;
          }
          setState({
            kind: "polling",
            provider: submitted.provider,
            jobId: submitted.jobId,
            language: submitted.language,
            attempt,
          });
          const pollRes = await apiFetch(
            `/api/doc-intel/jobs/${encodeURIComponent(submitted.jobId)}?provider=${encodeURIComponent(submitted.provider)}`,
            parseDocIntelPollResult,
            {
              headers: submitted.provider === "azure" ? buildAzureDocHeaders() : {},
              signal: controller.signal,
            },
          );
          if (controller.signal.aborted) {
            return;
          }
          if (!pollRes.ok || !pollRes.envelope?.data) {
            setState({
              kind: "error",
              message: pollRes.envelope?.message ?? "Could not check document extraction status.",
            });
            return;
          }
          const polled = pollRes.envelope.data;
          if (polled.status === "succeeded") {
            setState({
              kind: "completed",
              provider: polled.provider,
              jobId: polled.jobId,
              language: submitted.language,
              markdown: polled.extractedMarkdown ?? "",
              pageCount: polled.pageCount ?? 0,
              truncated: polled.truncated ?? false,
            });
            return;
          }
          if (polled.status === "failed") {
            setState({
              kind: "error",
              message: polled.errorMessage ?? "Document extraction failed.",
            });
            return;
          }
          if (attempt >= MAX_POLL_ATTEMPTS) {
            setState({
              kind: "error",
              message: "Document extraction timed out while polling. Try a smaller file.",
            });
            return;
          }
          const delayMs = POLL_DELAYS_MS[Math.min(attempt - 1, POLL_DELAYS_MS.length - 1)] ?? 8_000;
          await new Promise<void>((resolve) => {
            timerRef.current = setTimeout(resolve, delayMs);
          });
          if (!controller.signal.aborted) {
            await pollLoop(attempt + 1);
          }
        };

        await pollLoop(1);
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        setState({ kind: "error", message: "Network error while processing document." });
      }
    },
    [cleanup],
  );

  return { state, submitFile, reset };
}
