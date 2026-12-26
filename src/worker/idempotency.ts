import { errorEnvelope, type ApiEnvelope, type ApiErrorDetail, type ApiScalar } from "../shared/api-envelope.js";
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
  | { readonly kind: "in_progress" }
  | { readonly kind: "corrupt" };

export interface IdempotencyStore {
  tryClaim(req: ClaimRequest): Promise<ClaimResult>;
  complete(scope: string, userId: string, key: string, envelope: ApiEnvelope<unknown>, nowMs: number): Promise<void>;
  failRetryable(scope: string, userId: string, key: string): Promise<void>;
}

const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_TTL_MS = 86_400_000;

function isApiScalar(value: unknown): value is ApiScalar {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

function parseApiErrorDetail(value: unknown): ApiErrorDetail | null | undefined {
  if (value === null) {
    return null;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  if (typeof rec["code"] !== "string" || typeof rec["retryable"] !== "boolean") {
    return undefined;
  }
  if (rec["details"] === undefined) {
    return { code: rec["code"], retryable: rec["retryable"] };
  }
  if (typeof rec["details"] !== "object" || rec["details"] === null || Array.isArray(rec["details"])) {
    return undefined;
  }
  const detailsRec = rec["details"] as Record<string, unknown>;
  const details: Record<string, ApiScalar> = {};
  for (const [k, v] of Object.entries(detailsRec)) {
    if (!isApiScalar(v)) {
      return undefined;
    }
    details[k] = v;
  }
  return { code: rec["code"], retryable: rec["retryable"], details };
}

function parseStoredEnvelope(raw: string | null): ApiEnvelope<unknown> | null {
  if (raw === null || raw.length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const rec = parsed as Record<string, unknown>;
  if (
    typeof rec["success"] !== "boolean" ||
    typeof rec["statusCode"] !== "number" ||
    !Number.isFinite(rec["statusCode"]) ||
    typeof rec["responseCode"] !== "string" ||
    typeof rec["message"] !== "string" ||
    typeof rec["requestId"] !== "string" ||
    typeof rec["timestamp"] !== "string" ||
    !("data" in rec) ||
    !("error" in rec)
  ) {
    return null;
  }
  const errorDetail = parseApiErrorDetail(rec["error"]);
  if (errorDetail === undefined) {
    return null;
  }
  return {
    success: rec["success"],
    statusCode: rec["statusCode"],
    responseCode: rec["responseCode"],
    message: rec["message"],
    requestId: rec["requestId"],
    timestamp: rec["timestamp"],
    data: rec["data"],
    error: errorDetail,
  };
}

/**
 * D1-backed IdempotencyStore persisting claims and completed envelopes in idempotency_keys.
 */
export class D1IdempotencyStore implements IdempotencyStore {
  private readonly db: D1Database;

  constructor(db: D1Database) {
    this.db = db;
  }

  async tryClaim(req: ClaimRequest): Promise<ClaimResult> {
    const leaseUntil = req.nowMs + req.leaseMs;
    const expiresAt = req.nowMs + DEFAULT_TTL_MS;

    const inserted = await this.db
      .prepare(
        `INSERT OR IGNORE INTO idempotency_keys (
          scope, user_id, key, request_hash, state, status_code, response_json,
          lease_until, expires_at, created_at
        ) VALUES (?1, ?2, ?3, ?4, 'in_progress', NULL, NULL, ?5, ?6, ?7)`,
      )
      .bind(req.scope, req.userId, req.key, req.requestHash, leaseUntil, expiresAt, req.nowMs)
      .run();

    if ((inserted.meta.changes ?? 0) === 1) {
      return { kind: "claimed" };
    }

    const reclaimed = await this.db
      .prepare(
        `UPDATE idempotency_keys
         SET request_hash = ?4,
             state = 'in_progress',
             status_code = NULL,
             response_json = NULL,
             lease_until = ?5,
             expires_at = ?6,
             created_at = ?7
         WHERE scope = ?1 AND user_id = ?2 AND key = ?3
           AND (
             expires_at <= ?7
             OR (
               request_hash = ?4
               AND (
                 state = 'failed_retryable'
                 OR (state = 'in_progress' AND lease_until <= ?7)
               )
             )
           )`,
      )
      .bind(req.scope, req.userId, req.key, req.requestHash, leaseUntil, expiresAt, req.nowMs)
      .run();

    if ((reclaimed.meta.changes ?? 0) === 1) {
      return { kind: "claimed" };
    }

    const row = await this.db
      .prepare(
        `SELECT request_hash, state, response_json, lease_until, expires_at
         FROM idempotency_keys
         WHERE scope = ?1 AND user_id = ?2 AND key = ?3`,
      )
      .bind(req.scope, req.userId, req.key)
      .first<{
        request_hash: string;
        state: IdempotencyState;
        response_json: string | null;
        lease_until: number;
        expires_at: number;
      }>();

    if (row === null) {
      return { kind: "in_progress" };
    }
    if (row.request_hash !== req.requestHash) {
      return { kind: "hash_mismatch" };
    }
    if (row.state === "completed") {
      const envelope = parseStoredEnvelope(row.response_json);
      if (envelope === null) {
        return { kind: "corrupt" };
      }
      return { kind: "replay", envelope };
    }
    return { kind: "in_progress" };
  }

  async complete(
    scope: string,
    userId: string,
    key: string,
    envelope: ApiEnvelope<unknown>,
    nowMs: number,
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE idempotency_keys
         SET state = 'completed',
             status_code = ?4,
             response_json = ?5,
             lease_until = ?6,
             expires_at = ?7
         WHERE scope = ?1 AND user_id = ?2 AND key = ?3`,
      )
      .bind(scope, userId, key, envelope.statusCode, JSON.stringify(envelope), nowMs, nowMs + DEFAULT_TTL_MS)
      .run();
  }

  async failRetryable(scope: string, userId: string, key: string): Promise<void> {
    await this.db
      .prepare(
        `UPDATE idempotency_keys
         SET state = 'failed_retryable',
             lease_until = 0
         WHERE scope = ?1 AND user_id = ?2 AND key = ?3`,
      )
      .bind(scope, userId, key)
      .run();
  }
}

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
 * the stored ApiEnvelope on identical retries.
 *
 * Example:
 * ```ts
 * const result = await withIdempotency(store, input, async () => okEnvelope(...));
 * ```
 */
export async function withIdempotency<TData>(
  store: IdempotencyStore,
  input: WithIdempotencyInput,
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
    return {
      replayed: true,
      envelope: claim.envelope as ApiEnvelope<TData | null>,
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

  if (claim.kind === "corrupt") {
    return {
      replayed: false,
      envelope: errorEnvelope({
        requestId: crypto.randomUUID(),
        statusCode: 500,
        responseCode: "IDEMPOTENCY_STORAGE_CORRUPT",
        message: "Stored idempotency response could not be parsed.",
        retryable: false,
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
