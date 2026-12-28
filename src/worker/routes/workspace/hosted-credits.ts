import { errorEnvelope } from "../../../shared/api-envelope.js";
import { utcDateKey } from "../../../shared/format-time.js";
import { evaluateCreditPolicy, type CreditPolicy } from "../../credits.js";
import { jsonResponse } from "../../http-utils.js";
import { getCreditPolicy } from "../../settings-store.js";
import { buildSettleReservationStatements } from "./turn-credits.js";

const DEFAULT_RESERVATION_TTL_MS = 120_000;

export interface HostedCreditReservation {
  readonly id: string;
  readonly userId: string;
  readonly usageDate: string;
  readonly estimatedInr: number;
}

export type HostedCreditPolicyResult =
  | { readonly ok: true; readonly policy: CreditPolicy }
  | { readonly ok: false; readonly response: Response };

export type AcquireHostedCreditResult =
  | { readonly ok: true; readonly reservation: HostedCreditReservation }
  | { readonly ok: false; readonly response: Response };

/**
 * Estimates hosted TTS INR spend based on input text length.
 */
export function estimateTtsInr(textLength: number): number {
  const safeChars = Number.isFinite(textLength) && textLength > 0 ? textLength : 0;
  return Math.max(0.05, Number(((safeChars / 1_000) * 0.15).toFixed(4)));
}

/**
 * Estimates hosted Document AI INR spend based on uploaded file size.
 */
export function estimateDocIntelInr(fileSizeBytes: number): number {
  const safeBytes = Number.isFinite(fileSizeBytes) && fileSizeBytes > 0 ? fileSizeBytes : 0;
  const sizeMb = safeBytes / (1024 * 1024);
  return Math.max(0.25, Number((0.25 + sizeMb * 0.1).toFixed(4)));
}

/**
 * Evaluates the dynamic D1 hosted credit policy and returns HTTP 402 when disabled or expired.
 */
export async function checkHostedCreditPolicy(
  db: D1Database,
  requestId: string,
  nowMs = Date.now(),
): Promise<HostedCreditPolicyResult> {
  const policy = await getCreditPolicy(db, nowMs);
  const check = evaluateCreditPolicy(policy);
  if (!check.allowed) {
    return {
      ok: false,
      response: jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 402,
          responseCode: check.responseCode ?? "HOSTED_CREDITS_DISABLED",
          message: "Hosted credits unavailable. Add a BYOK API key in Settings to continue.",
          retryable: false,
        }),
      ),
    };
  }
  return { ok: true, policy };
}

/**
 * Enforces hosted credit policy (402) and atomically reserves estimated INR spend in
 * credit_balances + credit_reservations (429 when daily limit is reached).
 */
export async function acquireHostedCreditReservation(
  db: D1Database,
  params: {
    readonly requestId: string;
    readonly userId: string;
    readonly estimatedInr: number;
    readonly nowMs?: number;
    readonly ttlMs?: number;
  },
): Promise<AcquireHostedCreditResult> {
  const now = params.nowMs ?? Date.now();
  const policyRes = await checkHostedCreditPolicy(db, params.requestId, now);
  if (!policyRes.ok) {
    return policyRes;
  }

  const estimatedInr =
    Number.isFinite(params.estimatedInr) && params.estimatedInr > 0
      ? Number(params.estimatedInr.toFixed(4))
      : 0.01;
  const usageDate = utcDateKey(now);
  const reservationId = `res_${crypto.randomUUID()}`;
  const ttlMs = params.ttlMs ?? DEFAULT_RESERVATION_TTL_MS;

  const reserveBatchResults = await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO credit_balances (user_id, usage_date, spent_inr, reserved_inr, updated_at)
         VALUES (?1, ?2, 0, 0, ?3)`,
      )
      .bind(params.userId, usageDate, now),
    db
      .prepare(
        `UPDATE credit_balances
         SET reserved_inr = ROUND(reserved_inr + ?1, 4), updated_at = ?2
         WHERE user_id = ?3
           AND usage_date = ?4
           AND ROUND(spent_inr + reserved_inr + ?1, 4) <= ROUND(?5, 4)`,
      )
      .bind(estimatedInr, now, params.userId, usageDate, policyRes.policy.dailyLimitInr),
    db
      .prepare(
        `INSERT INTO credit_reservations (id, user_id, usage_date, estimated_inr, status, expires_at, created_at)
         SELECT ?1, ?2, ?3, ?4, 'reserved', ?5, ?6
         WHERE changes() = 1`,
      )
      .bind(reservationId, params.userId, usageDate, estimatedInr, now + ttlMs, now),
  ]);

  const reserveUpdate = reserveBatchResults[1];
  if ((reserveUpdate?.meta.changes ?? 0) !== 1) {
    return {
      ok: false,
      response: jsonResponse<null>(
        params.requestId,
        errorEnvelope({
          requestId: params.requestId,
          statusCode: 429,
          responseCode: "DAILY_CREDIT_LIMIT_REACHED",
          message: "Daily hosted credit limit reached. Add a BYOK API key in Settings to continue.",
          retryable: false,
        }),
      ),
    };
  }

  return {
    ok: true,
    reservation: {
      id: reservationId,
      userId: params.userId,
      usageDate,
      estimatedInr,
    },
  };
}

/**
 * Atomically settles a hosted credit reservation in credit_balances and credit_reservations.
 */
export async function settleHostedCreditReservation(
  db: D1Database,
  reservation: HostedCreditReservation,
  actualInr: number,
  nowMs = Date.now(),
): Promise<void> {
  const safeActual =
    Number.isFinite(actualInr) && actualInr >= 0
      ? Number(actualInr.toFixed(4))
      : reservation.estimatedInr;
  await db.batch(
    buildSettleReservationStatements(db, {
      userId: reservation.userId,
      usageDate: reservation.usageDate,
      reservationId: reservation.id,
      estimatedInr: reservation.estimatedInr,
      actualInr: safeActual,
      nowMs,
    }),
  );
}

/**
 * Atomically releases a hosted credit reservation on upstream failure without leaking reserved_inr.
 */
export async function releaseHostedCreditReservation(
  db: D1Database,
  reservation: HostedCreditReservation,
  nowMs = Date.now(),
): Promise<void> {
  await db.batch([
    db
      .prepare(
        `UPDATE credit_balances
         SET reserved_inr = ROUND(MAX(0, reserved_inr - ?1), 4),
             updated_at = ?2
         WHERE user_id = ?3
           AND usage_date = ?4
           AND EXISTS (
             SELECT 1 FROM credit_reservations
             WHERE id = ?5 AND status = 'reserved'
           )`,
      )
      .bind(
        reservation.estimatedInr,
        nowMs,
        reservation.userId,
        reservation.usageDate,
        reservation.id,
      ),
    db
      .prepare(
        `UPDATE credit_reservations
         SET status = 'released'
         WHERE id = ?1 AND status = 'reserved'`,
      )
      .bind(reservation.id),
  ]);
}
