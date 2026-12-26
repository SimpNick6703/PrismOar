import { assertSafeHttpsUrl } from "./security.js";

export const DEFAULT_USER_AGENT = "PrismOar/1.0";
const MIN_TIMEOUT_MS = 1;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 10_000;

export const RESERVED_OUTBOUND_HEADERS: ReadonlySet<string> = new Set([
  "user-agent",
  "content-type",
  "host",
]);

/**
 * Returns true if the header name is reserved and must not be overwritten by caller config.
 */
export function isReservedOutboundHeader(name: string): boolean {
  return RESERVED_OUTBOUND_HEADERS.has(name.trim().toLowerCase());
}

/**
 * Clamps a timeout duration into safe positive bounds for AbortSignal.timeout.
 */
export function clampOutboundTimeoutMs(
  timeoutMs: number | undefined,
  fallbackMs: number = DEFAULT_TIMEOUT_MS,
): number {
  const safeFallback =
    Number.isFinite(fallbackMs) && fallbackMs > 0
      ? Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(fallbackMs)))
      : DEFAULT_TIMEOUT_MS;
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return safeFallback;
  }
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(timeoutMs)));
}

/**
 * Safely cancels an unconsumed Response body stream to release Workers connection slots.
 */
export async function cancelResponseBody(response: Response): Promise<void> {
  if (!response.bodyUsed && response.body !== null) {
    try {
      await response.body.cancel();
    } catch {
      // Ignore cancellation failures on already-closed or synthetic streams.
    }
  }
}

export interface SafeFetchOptions {
  readonly method?: string | undefined;
  readonly headers?: HeadersInit | undefined;
  readonly body?: BodyInit | null | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

/**
 * Executes an outbound HTTPS fetch with SSRF validation, clamped AbortSignal.timeout,
 * redirect: "manual", non-overridable User-Agent: PrismOar/1.0, and deterministic
 * response body cancellation on every exit path.
 */
export async function safeFetch<T>(
  url: string,
  options: SafeFetchOptions,
  handler: (response: Response) => Promise<T> | T,
): Promise<T> {
  const safeUrl = assertSafeHttpsUrl(url).toString();
  const headers = new Headers(options.headers);
  headers.delete("host");
  headers.set("User-Agent", DEFAULT_USER_AGENT);

  const timeoutMs = clampOutboundTimeoutMs(options.timeoutMs);
  const fetchFn = options.fetchImpl ?? fetch;

  const init: RequestInit = {
    method: options.method ?? "GET",
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
    ...(options.body !== undefined ? { body: options.body } : {}),
  };

  const response = await fetchFn(safeUrl, init);
  try {
    return await handler(response);
  } finally {
    await cancelResponseBody(response);
  }
}
