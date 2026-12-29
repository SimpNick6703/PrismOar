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
import { trimPdfToMaxPages, type TrimPdfResult } from "./pdf-trim.js";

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
      readonly originalPages?: number | undefined;
      readonly trimmedPages?: number | undefined;
    }
  | { readonly kind: "error"; readonly message: string };

export interface DocIntelControllerDeps {
  readonly apiFetchImpl?: typeof apiFetch;
  readonly buildAzureHeaders?: () => Record<string, string>;
  readonly trimPdfImpl?: (file: File, maxPages?: number) => Promise<TrimPdfResult>;
  readonly setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
  readonly onStateChange: (next: DocIntelUiState) => void;
}

export interface DocIntelController {
  readonly submitFile: (file: File, language: string, provider: DocIntelProviderId) => Promise<void>;
  readonly reset: () => void;
  readonly cleanup: () => void;
}

function sleepWithAbort(
  delayMs: number,
  signal: AbortSignal,
  setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>,
  clearTimer: (id: ReturnType<typeof setTimeout>) => void,
): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let timerId: ReturnType<typeof setTimeout> | null = null;
    const onAbort = (): void => {
      if (timerId !== null) {
        clearTimer(timerId);
        timerId = null;
      }
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    timerId = setTimer(() => {
      timerId = null;
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
  });
}

/**
 * Dependency-injected state-transition controller for Document AI extraction.
 * Guards every async continuation and backoff timer with a monotonic generation
 * token and AbortSignal so cancelled or superseded jobs never corrupt state.
 */
export function createDocIntelController(deps: DocIntelControllerDeps): DocIntelController {
  const fetchApi = deps.apiFetchImpl ?? apiFetch;
  const getAzureHeaders = deps.buildAzureHeaders ?? buildAzureDocHeaders;
  const trimPdf = deps.trimPdfImpl ?? trimPdfToMaxPages;
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((id) => clearTimeout(id));

  let abortController: AbortController | null = null;
  let generation = 0;

  const cleanup = (): void => {
    generation += 1;
    abortController?.abort();
    abortController = null;
  };

  const reset = (): void => {
    cleanup();
    deps.onStateChange({ kind: "idle" });
  };

  const submitFile = async (
    file: File,
    language: string,
    provider: DocIntelProviderId,
  ): Promise<void> => {
    cleanup();
    const gen = ++generation;

    if (!isSupportedDocIntelLanguage(language)) {
      deps.onStateChange({ kind: "error", message: "Select a supported document language." });
      return;
    }
    if (file.size > DOC_INTEL_LIMITS.maxWorkerPayloadBytes) {
      deps.onStateChange({
        kind: "error",
        message: "File exceeds the 100 MB Cloudflare Workers upload limit.",
      });
      return;
    }

    deps.onStateChange({ kind: "validating" });
    const controller = new AbortController();
    abortController = controller;
    const isStale = (): boolean => controller.signal.aborted || gen !== generation;

    try {
      let uploadFile = file;
      let originalPages: number | undefined;
      let trimmedPages: number | undefined;
      const headerBytes = new Uint8Array(await file.slice(0, 8).arrayBuffer());
      if (isStale()) {
        return;
      }
      if (provider === "sarvam" && file.name.toLowerCase().endsWith(".pdf")) {
        const trimResult = await trimPdf(file, DOC_INTEL_LIMITS.maxPagesSarvam);
        if (isStale()) {
          return;
        }
        if (trimResult.trimmed && trimResult.originalPages !== null && trimResult.keptPages !== null) {
          uploadFile = trimResult.file;
          originalPages = trimResult.originalPages;
          trimmedPages = trimResult.keptPages;
        }
      }

      const uploadHeaderBytes =
        uploadFile === file ? headerBytes : new Uint8Array(await uploadFile.slice(0, 8).arrayBuffer());
      if (isStale()) {
        return;
      }
      const validation = validateDocUpload({
        filename: uploadFile.name,
        declaredMime: uploadFile.type,
        sizeBytes: uploadFile.size,
        headerBytes: uploadHeaderBytes,
        provider,
      });
      if (!validation.ok) {
        deps.onStateChange({ kind: "error", message: validation.message });
        return;
      }

      const formData = new FormData();
      formData.append("file", uploadFile, uploadFile.name);
      formData.append("language", language);
      formData.append("provider", provider);

      const azureHeaders = provider === "azure" ? getAzureHeaders() : {};
      const submitRes = await fetchApi("/api/doc-intel/jobs", parseDocIntelSubmitResult, {
        method: "POST",
        headers: azureHeaders,
        body: formData,
        signal: controller.signal,
      });

      if (isStale()) {
        return;
      }
      if (!submitRes.ok || !submitRes.envelope?.data) {
        deps.onStateChange({
          kind: "error",
          message: submitRes.envelope?.message ?? "Document upload failed.",
        });
        return;
      }

      const submitted = submitRes.envelope.data;
      const pollLoop = async (attempt: number): Promise<void> => {
        if (isStale()) {
          return;
        }
        deps.onStateChange({
          kind: "polling",
          provider: submitted.provider,
          jobId: submitted.jobId,
          language: submitted.language,
          attempt,
        });
        const pollRes = await fetchApi(
          `/api/doc-intel/jobs/${encodeURIComponent(submitted.jobId)}?provider=${encodeURIComponent(submitted.provider)}`,
          parseDocIntelPollResult,
          {
            headers: submitted.provider === "azure" ? getAzureHeaders() : {},
            signal: controller.signal,
          },
        );
        if (isStale()) {
          return;
        }
        if (!pollRes.ok || !pollRes.envelope?.data) {
          deps.onStateChange({
            kind: "error",
            message: pollRes.envelope?.message ?? "Could not check document extraction status.",
          });
          return;
        }
        const polled = pollRes.envelope.data;
        if (polled.status === "succeeded") {
          deps.onStateChange({
            kind: "completed",
            provider: polled.provider,
            jobId: polled.jobId,
            language: submitted.language,
            markdown: polled.extractedMarkdown ?? "",
            pageCount: polled.pageCount ?? 0,
            truncated: polled.truncated ?? false,
            ...(originalPages !== undefined ? { originalPages } : {}),
            ...(trimmedPages !== undefined ? { trimmedPages } : {}),
          });
          return;
        }
        if (polled.status === "failed") {
          deps.onStateChange({
            kind: "error",
            message: polled.errorMessage ?? "Document extraction failed.",
          });
          return;
        }
        if (attempt >= MAX_POLL_ATTEMPTS) {
          deps.onStateChange({
            kind: "error",
            message: "Document extraction timed out while polling. Try a smaller file.",
          });
          return;
        }
        const delayMs = POLL_DELAYS_MS[Math.min(attempt - 1, POLL_DELAYS_MS.length - 1)] ?? 8_000;
        await sleepWithAbort(delayMs, controller.signal, setTimer, clearTimer);
        if (!isStale()) {
          await pollLoop(attempt + 1);
        }
      };

      await pollLoop(1);
    } catch (err: unknown) {
      if (isStale() || (err instanceof DOMException && err.name === "AbortError")) {
        return;
      }
      deps.onStateChange({ kind: "error", message: "Network error while processing document." });
    }
  };

  return { submitFile, reset, cleanup };
}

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
  const controllerRef = useRef<DocIntelController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = createDocIntelController({
      onStateChange: setState,
    });
  }

  useEffect(() => {
    const controller = controllerRef.current;
    return () => {
      controller?.cleanup();
    };
  }, []);

  const submitFile = useCallback(
    async (file: File, language: string, provider: DocIntelProviderId): Promise<void> => {
      await controllerRef.current?.submitFile(file, language, provider);
    },
    [],
  );

  const reset = useCallback((): void => {
    controllerRef.current?.reset();
  }, []);

  return { state, submitFile, reset };
}
