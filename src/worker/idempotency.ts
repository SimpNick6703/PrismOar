import { errorEnvelope, type ApiEnvelope } from "../shared/api-envelope.js";
import { parseApiEnvelope, type Parser } from "../shared/runtime-guards.js";
import { sha256Hex } from "./crypto.js";

export type IdempotencyState = "in_progress" | "completed" | "failed_retryable";

export interface IdempotencyRecord {
  readonly requestHash: string;
  readonly state: IdempotencyState;
  readonly envelope: ApiEnvelope<unknown> | null;
  readonly leaseUntil: number;
  readonly expiresAt: number;
}

export interface ClaimRequest {
  readonly scope: string;
  readonly userId: string;
  readonly key: string;
  readonly requestHash: string;
  readonly nowMs: number;
  readonly leaseMs: number;
}

export type ClaimResult =
  | { readonly kind: "claimed" }
  | { readonly kind: "replay"; readonly envelope: ApiEnvelope<unknown> }
  | { readonly kind: "hash_mismatch" }
  | { readonly kind: "in_progress" };

export interface IdempotencyStore {
  tryClaim(req: ClaimRequest): Promise<ClaimResult>;
  complete(scope: string, userId: string, key: string, envelope: ApiEnvelope<unknown>, nowMs: number): Promise<void>;
  failRetryable(scope: string, userId: string, key: string): Promise<void>;
}

const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_TTL_MS = 86_400_000;

/**
 * In-memory IdempotencyStore implementation for unit tests and local checks.
 *
 * Example:
 * ```ts
 * const store = new InMemoryIdempotencyStore();
 * ```
 */
export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly records = new Map<string, IdempotencyRecord>();

  private keyOf(scope: string, userId: string, key: string): string {
    return `${scope}:${userId}:${key}`;
  }

  async tryClaim(req: ClaimRequest): Promise<ClaimResult> {
    const id = this.keyOf(req.scope, req.userId, req.key);
    const existing = this.records.get(id);

    if (existing !== undefined && existing.expiresAt > req.nowMs) {
      if (existing.requestHash !== req.requestHash) {
        return { kind: "hash_mismatch" };
      }
      if (existing.state === "completed" && existing.envelope !== null) {
        return { kind: "replay", envelope: existing.envelope };
      }
      if (existing.state === "in_progress" && existing.leaseUntil > req.nowMs) {
        return { kind: "in_progress" };
      }
    }

    this.records.set(id, {
      requestHash: req.requestHash,
      state: "in_progress",
      envelope: null,
      leaseUntil: req.nowMs + req.leaseMs,
      expiresAt: req.nowMs + DEFAULT_TTL_MS,
    });
    return { kind: "claimed" };
  }

  async complete(
    scope: string,
    userId: string,
    key: string,
    envelope: ApiEnvelope<unknown>,
    nowMs: number,
  ): Promise<void> {
    const id = this.keyOf(scope, userId, key);
    const existing = this.records.get(id);
    if (existing === undefined) {
      return;
    }
    this.records.set(id, {
      ...existing,
      state: "completed",
      envelope,
      leaseUntil: nowMs,
      expiresAt: nowMs + DEFAULT_TTL_MS,
    });
  }

  async failRetryable(scope: string, userId: string, key: string): Promise<void> {
    const id = this.keyOf(scope, userId, key);
    const existing = this.records.get(id);
    if (existing === undefined) {
      return;
    }
    this.records.set(id, {
      ...existing,
      state: "failed_retryable",
      leaseUntil: 0,
    });
  }
}

export interface WithIdempotencyInput {
  readonly scope: string;
  readonly userId: string;
  readonly key: string;
  readonly payloadJson: string;
  readonly nowMs?: number;
  readonly requestHashOverride?: string;
}

export interface WithIdempotencyResult<TData> {
  readonly replayed: boolean;
  readonly envelope: ApiEnvelope<TData | null>;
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
          requestId: crypto.randomUUID(),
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
        requestId: crypto.randomUUID(),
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
        requestId: crypto.randomUUID(),
        statusCode: 409,
        responseCode: "REQUEST_IN_PROGRESS",
        message: "A request with this Idempotency-Key is currently in progress.",
        retryable: true,
      }),
    };
  }

  try {
    const envelope = await handler();
    await store.complete(input.scope, input.userId, input.key, envelope, nowMs);
    return { replayed: false, envelope };
  } catch (err) {
    await store.failRetryable(input.scope, input.userId, input.key);
    throw err;
  }
}
