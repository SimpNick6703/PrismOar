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
 * Safely cancels an unlocked Response body stream to release Workers connection slots.
 */
export async function cancelResponseBody(response: Response): Promise<void> {
  if (response.body !== null && !response.body.locked) {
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
  readonly signal?: AbortSignal | undefined;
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
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal =
    options.signal !== undefined
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;
  const fetchFn = options.fetchImpl ?? fetch;

  const init: RequestInit = {
    method: options.method ?? "GET",
    headers,
    redirect: "manual",
    signal,
    ...(options.body !== undefined ? { body: options.body } : {}),
  };

  const response = await fetchFn(safeUrl, init);
  try {
    return await handler(response);
  } finally {
    await cancelResponseBody(response);
  }
}

const RESPONSE_TEXT_DECODER = new TextDecoder();

/**
 * Thrown when an upstream Response body exceeds the configured byte ceiling.
 */
export class ResponseSizeLimitError extends Error {
  readonly maxBytes: number;
  readonly actualBytes: number | undefined;

  constructor(maxBytes: number, actualBytes?: number) {
    super(`Upstream response body exceeds the ${maxBytes}-byte limit.`);
    this.name = "ResponseSizeLimitError";
    this.maxBytes = maxBytes;
    this.actualBytes = actualBytes;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Reads an upstream Response body as bytes while enforcing a strict byte ceiling.
 * Checks Content-Length up front and cancels the ReadableStream immediately if
 * received bytes exceed maxBytes.
 */
export async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const safeMaxBytes = Number.isFinite(maxBytes) && maxBytes >= 0 ? Math.floor(maxBytes) : 0;
  const contentLengthHeader = response.headers.get("Content-Length");
  if (contentLengthHeader !== null) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > safeMaxBytes) {
      await cancelResponseBody(response);
      throw new ResponseSizeLimitError(safeMaxBytes, declaredBytes);
    }
  }

  const stream = response.body;
  if (stream === null) {
    return new Uint8Array(0);
  }

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value === undefined || value.byteLength === 0) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > safeMaxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancellation errors on synthetic or closed streams.
        }
        throw new ResponseSizeLimitError(safeMaxBytes, totalBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (totalBytes === 0) {
    return new Uint8Array(0);
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Reads and parses an upstream JSON Response body while enforcing a strict byte ceiling.
 */
export async function readBoundedResponseJson(
  response: Response,
  maxBytes: number,
): Promise<unknown> {
  const bytes = await readBoundedResponseBytes(response, maxBytes);
  const text = RESPONSE_TEXT_DECODER.decode(bytes);
  return JSON.parse(text) as unknown;
}
