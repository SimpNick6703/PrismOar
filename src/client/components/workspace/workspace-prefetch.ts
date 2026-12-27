import type { Parser } from "../../../shared/runtime-guards.js";
import { apiFetch, type ApiResult } from "../../api.js";

const SHOW_PROVISIONED_STORAGE_KEY = "prismoar.models.showProvisioned";

function passThroughData(value: unknown): unknown {
  return value;
}

function parsePrefetchedResult<TData>(
  res: ApiResult<unknown>,
  parseData: Parser<TData>,
): ApiResult<TData> {
  if (res.envelope === null) {
    return { ok: false, status: res.status, envelope: null };
  }
  if (res.envelope.data === null) {
    if (res.envelope.success) {
      return { ok: false, status: res.status, envelope: null };
    }
    return {
      ok: false,
      status: res.status,
      envelope: { ...res.envelope, data: null },
    };
  }
  const parsed = parseData(res.envelope.data);
  if (parsed === null) {
    return { ok: false, status: res.status, envelope: null };
  }
  return {
    ok: res.ok,
    status: res.status,
    envelope: { ...res.envelope, data: parsed },
  };
}

export interface WorkspacePrefetch {
  readonly consumeThreads: <T>(parse: Parser<T>) => Promise<ApiResult<T>> | null;
  readonly consumeModels: <T>(parse: Parser<T>) => Promise<ApiResult<T>> | null;
  readonly consumeCredits: <T>(parse: Parser<T>) => Promise<ApiResult<T>> | null;
  readonly consumePreferences: <T>(parse: Parser<T>) => Promise<ApiResult<T>> | null;
  readonly consumeThreadDetail: <T>(
    threadId: string,
    parse: Parser<T>,
  ) => Promise<ApiResult<T>> | null;
  readonly cancel: () => void;
}

export interface CreateWorkspacePrefetchOptions {
  readonly includeThreads: boolean;
  readonly threadId?: string | null;
  readonly apiFetchImpl?: typeof apiFetch;
  readonly readShowProvisioned?: () => boolean;
}

function defaultReadShowProvisioned(): boolean {
  try {
    return window.localStorage.getItem(SHOW_PROVISIONED_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

/**
 * Starts signed-in workspace API requests in parallel and hands off consume-once
 * promises so WorkspaceView reuses pending responses on mount without duplicate
 * fetches or pulling workspace parser modules into the main entry bundle.
 */
export function createWorkspacePrefetch(
  options: CreateWorkspacePrefetchOptions,
): WorkspacePrefetch {
  const fetchApi = options.apiFetchImpl ?? apiFetch;
  const readShowProvisioned = options.readShowProvisioned ?? defaultReadShowProvisioned;
  const controller = new AbortController();
  let cancelled = false;

  const includeProvisioned = readShowProvisioned();
  const modelsPath = includeProvisioned ? "/api/models?includeProvisioned=true" : "/api/models";

  let threadsPromise: Promise<ApiResult<unknown>> | null = options.includeThreads
    ? fetchApi("/api/threads", passThroughData, { signal: controller.signal })
    : null;
  let modelsPromise: Promise<ApiResult<unknown>> | null = fetchApi(modelsPath, passThroughData, {
    signal: controller.signal,
  });
  let creditsPromise: Promise<ApiResult<unknown>> | null = fetchApi(
    "/api/me/credits",
    passThroughData,
    { signal: controller.signal },
  );
  let prefsPromise: Promise<ApiResult<unknown>> | null = fetchApi(
    "/api/me/preferences",
    passThroughData,
    { signal: controller.signal },
  );

  const initialThreadId = options.threadId ?? null;
  let threadDetailTargetId: string | null = initialThreadId;
  let threadDetailPromise: Promise<ApiResult<unknown>> | null =
    initialThreadId !== null
      ? fetchApi(`/api/threads/${encodeURIComponent(initialThreadId)}`, passThroughData, {
          signal: controller.signal,
        })
      : null;

  // Suppress unhandled rejection warnings if a prefetched request is aborted before consumption.
  const silence = (p: Promise<unknown> | null): void => {
    p?.catch(() => undefined);
  };
  silence(threadsPromise);
  silence(modelsPromise);
  silence(creditsPromise);
  silence(prefsPromise);
  silence(threadDetailPromise);

  return {
    consumeThreads<T>(parse: Parser<T>) {
      if (cancelled || threadsPromise === null) return null;
      const p = threadsPromise;
      threadsPromise = null;
      return p.then((res) => parsePrefetchedResult(res, parse));
    },
    consumeModels<T>(parse: Parser<T>) {
      if (cancelled || modelsPromise === null) return null;
      const p = modelsPromise;
      modelsPromise = null;
      return p.then((res) => parsePrefetchedResult(res, parse));
    },
    consumeCredits<T>(parse: Parser<T>) {
      if (cancelled || creditsPromise === null) return null;
      const p = creditsPromise;
      creditsPromise = null;
      return p.then((res) => parsePrefetchedResult(res, parse));
    },
    consumePreferences<T>(parse: Parser<T>) {
      if (cancelled || prefsPromise === null) return null;
      const p = prefsPromise;
      prefsPromise = null;
      return p.then((res) => parsePrefetchedResult(res, parse));
    },
    consumeThreadDetail<T>(threadId: string, parse: Parser<T>) {
      if (cancelled || threadDetailPromise === null || threadDetailTargetId !== threadId) {
        return null;
      }
      const p = threadDetailPromise;
      threadDetailPromise = null;
      threadDetailTargetId = null;
      return p.then((res) => parsePrefetchedResult(res, parse));
    },
    cancel() {
      if (cancelled) return;
      cancelled = true;
      threadsPromise = null;
      modelsPromise = null;
      creditsPromise = null;
      prefsPromise = null;
      threadDetailPromise = null;
      threadDetailTargetId = null;
      controller.abort();
    },
  };
}
