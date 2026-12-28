import { type ApiEnvelope, type ApiErrorDetail } from "../shared/api-envelope.js";
import {
  parseApiErrorDetail,
  parseBoolean,
  parseFiniteNumber,
  parseRecord,
  parseString,
} from "../shared/runtime-guards.js";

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
  | { readonly kind: "claimed"; readonly leaseUntil: number }
  | { readonly kind: "replay"; readonly envelope: ApiEnvelope<unknown> }
  | { readonly kind: "hash_mismatch" }
  | { readonly kind: "in_progress" }
  | { readonly kind: "corrupt" };

export interface IdempotencyStore {
  tryClaim(req: ClaimRequest): Promise<ClaimResult>;
  complete(
    scope: string,
    userId: string,
    key: string,
    envelope: ApiEnvelope<unknown>,
    nowMs: number,
    leaseUntil: number,
  ): Promise<void>;
  failRetryable(
    scope: string,
    userId: string,
    key: string,
    leaseUntil: number,
  ): Promise<void>;
}

export const DEFAULT_IDEMPOTENCY_TTL_MS = 86_400_000;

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
  const rec = parseRecord(parsed);
  if (rec === null || !("data" in rec) || !("error" in rec)) {
    return null;
  }
  const success = parseBoolean(rec["success"]);
  const statusCode = parseFiniteNumber(rec["statusCode"]);
  const responseCode = parseString(rec["responseCode"]);
  const message = parseString(rec["message"]);
  const requestId = parseString(rec["requestId"]);
  const timestamp = parseString(rec["timestamp"]);
  if (
    success === null ||
    statusCode === null ||
    responseCode === null ||
    message === null ||
    requestId === null ||
    timestamp === null
  ) {
    return null;
  }
  const rawError = rec["error"];
  let errorDetail: ApiErrorDetail | null = null;
  if (rawError !== null) {
    errorDetail = parseApiErrorDetail(rawError);
    if (errorDetail === null) {
      return null;
    }
  }
  return {
    success,
    statusCode,
    responseCode,
    message,
    requestId,
    timestamp,
    data: rec["data"],
    error: errorDetail,
  };
}

interface IdempotencyClaimRow {
  readonly claimed: number;
}

interface IdempotencyKeyRow {
  readonly request_hash: string;
  readonly state: IdempotencyState;
  readonly response_json: string | null;
  readonly lease_until: number;
  readonly expires_at: number;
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
    const expiresAt = req.nowMs + DEFAULT_IDEMPOTENCY_TTL_MS;

    const upsertStmt = this.db
      .prepare(
        `INSERT INTO idempotency_keys (
          scope, user_id, key, request_hash, state, status_code, response_json,
          lease_until, expires_at, created_at
        ) VALUES (?1, ?2, ?3, ?4, 'in_progress', NULL, NULL, ?5, ?6, ?7)
        ON CONFLICT(scope, user_id, key) DO UPDATE SET
          request_hash = excluded.request_hash,
          state = 'in_progress',
          status_code = NULL,
          response_json = NULL,
          lease_until = excluded.lease_until,
          expires_at = excluded.expires_at,
          created_at = excluded.created_at
        WHERE idempotency_keys.expires_at <= excluded.created_at
           OR (
             idempotency_keys.request_hash = excluded.request_hash
             AND (
               idempotency_keys.state = 'failed_retryable'
               OR (idempotency_keys.state = 'in_progress' AND idempotency_keys.lease_until <= excluded.created_at)
             )
           )
        RETURNING 1 AS claimed`,
      )
      .bind(req.scope, req.userId, req.key, req.requestHash, leaseUntil, expiresAt, req.nowMs);

    const selectStmt = this.db
      .prepare(
        `SELECT request_hash, state, response_json, lease_until, expires_at
         FROM idempotency_keys
         WHERE scope = ?1 AND user_id = ?2 AND key = ?3
         LIMIT 1`,
      )
      .bind(req.scope, req.userId, req.key);

    const [claimRes, selectRes] = await this.db.batch<
      IdempotencyClaimRow | IdempotencyKeyRow
    >([upsertStmt, selectStmt]);

    const claimRow = claimRes?.results[0];
    if (claimRow !== undefined && "claimed" in claimRow && claimRow.claimed === 1) {
      return { kind: "claimed", leaseUntil };
    }

    const existingRow = selectRes?.results[0];
    const row =
      existingRow !== undefined && "request_hash" in existingRow ? existingRow : null;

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
    leaseUntil: number,
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE idempotency_keys
         SET state = 'completed',
             status_code = ?4,
             response_json = ?5,
             lease_until = ?6,
             expires_at = ?7
         WHERE scope = ?1 AND user_id = ?2 AND key = ?3
           AND state = 'in_progress' AND lease_until = ?8`,
      )
      .bind(
        scope,
        userId,
        key,
        envelope.statusCode,
        JSON.stringify(envelope),
        nowMs,
        nowMs + DEFAULT_IDEMPOTENCY_TTL_MS,
        leaseUntil,
      )
      .run();
  }

  async failRetryable(
    scope: string,
    userId: string,
    key: string,
    leaseUntil: number,
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE idempotency_keys
         SET state = 'failed_retryable',
             lease_until = 0
         WHERE scope = ?1 AND user_id = ?2 AND key = ?3
           AND state = 'in_progress' AND lease_until = ?4`,
      )
      .bind(scope, userId, key, leaseUntil)
      .run();
  }
}

/**
 * In-memory IdempotencyStore implementation for unit tests and local checks.
 */
export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly records = new Map<string, IdempotencyRecord>();

  constructor(initialRecords?: Iterable<readonly [string, IdempotencyRecord]>) {
    if (initialRecords !== undefined) {
      for (const [id, record] of initialRecords) {
        this.records.set(id, record);
      }
    }
  }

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
      if (existing.state === "completed") {
        if (existing.envelope === null) {
          return { kind: "corrupt" };
        }
        return { kind: "replay", envelope: existing.envelope };
      }
      if (existing.state === "in_progress" && existing.leaseUntil > req.nowMs) {
        return { kind: "in_progress" };
      }
    }

    const leaseUntil = req.nowMs + req.leaseMs;
    this.records.set(id, {
      requestHash: req.requestHash,
      state: "in_progress",
      envelope: null,
      leaseUntil,
      expiresAt: req.nowMs + DEFAULT_IDEMPOTENCY_TTL_MS,
    });
    return { kind: "claimed", leaseUntil };
  }

  async complete(
    scope: string,
    userId: string,
    key: string,
    envelope: ApiEnvelope<unknown>,
    nowMs: number,
    leaseUntil: number,
  ): Promise<void> {
    const id = this.keyOf(scope, userId, key);
    const existing = this.records.get(id);
    if (
      existing === undefined ||
      existing.state !== "in_progress" ||
      existing.leaseUntil !== leaseUntil
    ) {
      return;
    }
    this.records.set(id, {
      ...existing,
      state: "completed",
      envelope,
      leaseUntil: nowMs,
      expiresAt: nowMs + DEFAULT_IDEMPOTENCY_TTL_MS,
    });
  }

  async failRetryable(
    scope: string,
    userId: string,
    key: string,
    leaseUntil: number,
  ): Promise<void> {
    const id = this.keyOf(scope, userId, key);
    const existing = this.records.get(id);
    if (
      existing === undefined ||
      existing.state !== "in_progress" ||
      existing.leaseUntil !== leaseUntil
    ) {
      return;
    }
    this.records.set(id, {
      ...existing,
      state: "failed_retryable",
      leaseUntil: 0,
    });
  }
}
