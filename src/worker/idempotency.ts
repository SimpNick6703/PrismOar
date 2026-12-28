import { errorEnvelope, type ApiEnvelope } from "../shared/api-envelope.js";
import { parseApiEnvelope, type Parser } from "../shared/runtime-guards.js";
import { sha256Hex } from "./crypto.js";
import type { IdempotencyStore } from "./idempotency-stores.js";

export {
  D1IdempotencyStore,
  InMemoryIdempotencyStore,
  type ClaimRequest,
  type ClaimResult,
  type IdempotencyRecord,
  type IdempotencyState,
  type IdempotencyStore,
} from "./idempotency-stores.js";

export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

const DEFAULT_LEASE_MS = 60_000;

export interface WithIdempotencyInput {
  readonly scope: string;
  readonly userId: string;
  readonly key: string;
  readonly payloadJson: string;
  readonly nowMs?: number;
  readonly requestHashOverride?: string;
  readonly requestId?: string;
}

export interface WithIdempotencyResult<TData> {
  readonly replayed: boolean;
  readonly envelope: ApiEnvelope<TData | null>;
}

function isRetryableEnvelope(envelope: ApiEnvelope<unknown>): boolean {
  return (
    envelope.statusCode >= 500 ||
    (envelope.success === false && envelope.error?.retryable === true)
  );
}

/**
 * Executes a mutating handler at most once per (scope, userId, key) and replays
 * the stored ApiEnvelope on identical retries after validating its runtime shape.
 *
 * Example:
 * ```ts
 * const result = await withIdempotency(store, input, parseReply, async () => okEnvelope(...));
 * ```
 */
export async function withIdempotency<TData>(
  store: IdempotencyStore,
  input: WithIdempotencyInput,
  parseData: Parser<TData>,
  handler: () => Promise<ApiEnvelope<TData>>,
): Promise<WithIdempotencyResult<TData>> {
  const nowMs = input.nowMs ?? Date.now();
  const requestId = input.requestId ?? crypto.randomUUID();
  const requestHash = input.requestHashOverride ?? (await sha256Hex(input.payloadJson));
  const claim = await store.tryClaim({
    scope: input.scope,
    userId: input.userId,
    key: input.key,
    requestHash,
    nowMs,
    leaseMs: DEFAULT_LEASE_MS,
  });

  if (claim.kind === "replay") {
    const validated = parseApiEnvelope(claim.envelope, parseData);
    if (validated === null) {
      return {
        replayed: false,
        envelope: errorEnvelope({
          requestId,
          statusCode: 500,
          responseCode: "IDEMPOTENCY_CACHE_CORRUPTED",
          message: "Cached idempotency response failed validation.",
          retryable: false,
        }),
      };
    }
    return {
      replayed: true,
      envelope: validated,
    };
  }

  if (claim.kind === "hash_mismatch") {
    return {
      replayed: false,
      envelope: errorEnvelope({
        requestId,
        statusCode: 422,
        responseCode: "IDEMPOTENCY_KEY_REUSED",
        message: "Idempotency-Key was already used with a different request payload.",
        retryable: false,
      }),
    };
  }

  if (claim.kind === "in_progress") {
    return {
      replayed: false,
      envelope: errorEnvelope({
        requestId,
        statusCode: 409,
        responseCode: "REQUEST_IN_PROGRESS",
        message: "A request with this Idempotency-Key is currently in progress.",
        retryable: true,
      }),
    };
  }

  if (claim.kind === "corrupt") {
    return {
      replayed: false,
      envelope: errorEnvelope({
        requestId,
        statusCode: 500,
        responseCode: "IDEMPOTENCY_STORAGE_CORRUPT",
        message: "Stored idempotency response could not be parsed.",
        retryable: false,
      }),
    };
  }

  try {
    const envelope = await handler();
    if (isRetryableEnvelope(envelope)) {
      await store.failRetryable(input.scope, input.userId, input.key, claim.leaseUntil);
    } else {
      await store.complete(input.scope, input.userId, input.key, envelope, nowMs, claim.leaseUntil);
    }
    return { replayed: false, envelope };
  } catch (err) {
    await store.failRetryable(input.scope, input.userId, input.key, claim.leaseUntil);
    throw err;
  }
}
