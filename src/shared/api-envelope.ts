export type ApiScalar = string | number | boolean | null;

export interface ApiErrorDetail {
  readonly code: string;
  readonly retryable: boolean;
  readonly details?: Readonly<Record<string, ApiScalar>>;
}

export interface ApiEnvelope<TData> {
  readonly success: boolean;
  readonly statusCode: number;
  readonly responseCode: string;
  readonly message: string;
  readonly requestId: string;
  readonly timestamp: string;
  readonly data: TData | null;
  readonly error: ApiErrorDetail | null;
}

export interface OkEnvelopeInput<TData> {
  readonly requestId: string;
  readonly data: TData;
  readonly message: string;
  readonly statusCode?: number;
  readonly responseCode?: string;
}

export interface ErrorEnvelopeInput {
  readonly requestId: string;
  readonly statusCode: number;
  readonly responseCode: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly details?: Readonly<Record<string, ApiScalar>>;
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * Validates an incoming request identifier header or generates a fresh UUID v4.
 *
 * Example:
 * ```ts
 * const id = resolveRequestId(request.headers.get("X-Request-Id"));
 * ```
 */
export function resolveRequestId(rawHeader: string | null): string {
  if (rawHeader !== null && REQUEST_ID_PATTERN.test(rawHeader)) {
    return rawHeader;
  }
  return crypto.randomUUID();
}

/**
 * Builds a standardized successful API response envelope.
 *
 * Example:
 * ```ts
 * okEnvelope({ requestId, data: { status: "ok" }, message: "Service healthy." });
 * ```
 */
export function okEnvelope<TData>(input: OkEnvelopeInput<TData>): ApiEnvelope<TData> {
  return {
    success: true,
    statusCode: input.statusCode ?? 200,
    responseCode: input.responseCode ?? "OK",
    message: input.message,
    requestId: input.requestId,
    timestamp: new Date().toISOString(),
    data: input.data,
    error: null,
  };
}

/**
 * Builds a standardized error API response envelope with null data.
 *
 * Example:
 * ```ts
 * errorEnvelope({
 *   requestId,
 *   statusCode: 404,
 *   responseCode: "NOT_FOUND",
 *   message: "Route not found.",
 *   retryable: false,
 * });
 * ```
 */
export function errorEnvelope(input: ErrorEnvelopeInput): ApiEnvelope<null> {
  const error: ApiErrorDetail =
    input.details !== undefined
      ? {
          code: input.responseCode,
          retryable: input.retryable,
          details: input.details,
        }
      : {
          code: input.responseCode,
          retryable: input.retryable,
        };

  return {
    success: false,
    statusCode: input.statusCode,
    responseCode: input.responseCode,
    message: input.message,
    requestId: input.requestId,
    timestamp: new Date().toISOString(),
    data: null,
    error,
  };
}
