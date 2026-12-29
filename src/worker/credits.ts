import { isValidEpochMs, utcDateKey } from "../shared/format-time.js";

const STRICT_ISO_TZ_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|([+-])(\d{2}):(\d{2}))$/;

function parseStrictIsoWithTimezone(value: string): number | null {
  const trimmed = value.trim();
  const match = STRICT_ISO_TZ_RE.exec(trimmed);
  if (match === null) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fractional = match[7];
  const millisecond = fractional === undefined ? 0 : Number(fractional.padEnd(3, "0").slice(0, 3));

  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }

  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, millisecond);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    return null;
  }

  let offsetMs = 0;
  if (match[8] !== "Z") {
    const sign = match[9] === "+" ? 1 : -1;
    const offsetHours = Number(match[10]);
    const offsetMinutes = Number(match[11]);
    if (offsetHours > 23 || offsetMinutes > 59) {
      return null;
    }
    offsetMs = sign * (offsetHours * 60 + offsetMinutes) * 60_000;
  }

  const utcMs = date.getTime() - offsetMs;
  if (!isValidEpochMs(utcMs)) {
    return null;
  }
  return utcMs;
}

export function roundInr4(value: number): number {
  if (!Number.isFinite(value) || Math.abs(value) >= 1e15) {
    return value;
  }
  const rounded = Number(value.toFixed(4));
  return rounded === 0 ? 0 : rounded;
}

export interface CreditPolicy {
  readonly dailyLimitInr: number;
  readonly expiresAtIso: string;
  readonly nowMs: number;
}

export interface CreditPolicyCheck {
  readonly allowed: boolean;
  readonly responseCode?: "HOSTED_CREDITS_DISABLED" | "HOSTED_CREDITS_EXPIRED";
}

export interface ReserveInput {
  readonly userId: string;
  readonly estimatedInr: number;
  readonly policy: CreditPolicy;
  readonly isByok?: boolean;
}

export type ReserveResult =
  | { readonly ok: true; readonly exempt: boolean; readonly reservationId: string }
  | {
      readonly ok: false;
      readonly statusCode: 400 | 402 | 429;
      readonly responseCode:
        | "INVALID_CREDIT_AMOUNT"
        | "HOSTED_CREDITS_DISABLED"
        | "HOSTED_CREDITS_EXPIRED"
        | "DAILY_CREDIT_LIMIT_REACHED";
    };

interface ReservationRecord {
  readonly userId: string;
  readonly usageDate: string;
  readonly estimatedInr: number;
  status: "reserved" | "settled" | "released";
}

interface BalanceRecord {
  spentInr: number;
  reservedInr: number;
}

/**
 * Fails closed when hosted credit limit or expiry is missing, invalid, or expired.
 *
 * Example:
 * ```ts
 * evaluateCreditPolicy({ dailyLimitInr: 100, expiresAtIso: "2026-12-31T23:59:00+05:30", nowMs });
 * ```
 */
export function evaluateCreditPolicy(policy: CreditPolicy): CreditPolicyCheck {
  if (!Number.isFinite(policy.dailyLimitInr) || policy.dailyLimitInr <= 0) {
    return { allowed: false, responseCode: "HOSTED_CREDITS_DISABLED" };
  }
  if (!isValidEpochMs(policy.nowMs)) {
    return { allowed: false, responseCode: "HOSTED_CREDITS_DISABLED" };
  }
  const expiresMs = parseStrictIsoWithTimezone(policy.expiresAtIso);
  if (expiresMs === null) {
    return { allowed: false, responseCode: "HOSTED_CREDITS_DISABLED" };
  }
  if (policy.nowMs >= expiresMs) {
    return { allowed: false, responseCode: "HOSTED_CREDITS_EXPIRED" };
  }
  return { allowed: true };
}

/**
 * In-memory atomic daily INR credit ledger matching the SQL transition rules.
 * Terminal states ("settled", "released") are immutable so double calls are no-ops.
 *
 * Example:
 * ```ts
 * const ledger = new InMemoryCreditLedger();
 * ```
 */
export class InMemoryCreditLedger {
  private readonly balances = new Map<string, BalanceRecord>();
  private readonly reservations = new Map<string, ReservationRecord>();

  private balanceKey(userId: string, usageDate: string): string {
    return `${userId}:${usageDate}`;
  }

  reserve(input: ReserveInput): ReserveResult {
    if (input.isByok === true) {
      return { ok: true, exempt: true, reservationId: "byok-exempt" };
    }
    const policyCheck = evaluateCreditPolicy(input.policy);
    if (!policyCheck.allowed) {
      return {
        ok: false,
        statusCode: 402,
        responseCode: policyCheck.responseCode ?? "HOSTED_CREDITS_DISABLED",
      };
    }
    if (!Number.isFinite(input.estimatedInr) || input.estimatedInr < 0) {
      return {
        ok: false,
        statusCode: 400,
        responseCode: "INVALID_CREDIT_AMOUNT",
      };
    }
    const estimated = roundInr4(input.estimatedInr);
    const usageDate = utcDateKey(input.policy.nowMs);
    const bKey = this.balanceKey(input.userId, usageDate);
    const bal = this.balances.get(bKey) ?? { spentInr: 0, reservedInr: 0 };

    if (
      !Number.isFinite(bal.spentInr) ||
      !Number.isFinite(bal.reservedInr) ||
      roundInr4(bal.spentInr + bal.reservedInr + estimated) > roundInr4(input.policy.dailyLimitInr)
    ) {
      return {
        ok: false,
        statusCode: 429,
        responseCode: "DAILY_CREDIT_LIMIT_REACHED",
      };
    }

    bal.reservedInr = roundInr4(bal.reservedInr + estimated);
    this.balances.set(bKey, bal);
    const reservationId = crypto.randomUUID();
    this.reservations.set(reservationId, {
      userId: input.userId,
      usageDate,
      estimatedInr: estimated,
      status: "reserved",
    });
    return { ok: true, exempt: false, reservationId };
  }

  settle(reservationId: string, actualInr: number): boolean {
    if (!Number.isFinite(actualInr) || actualInr < 0) {
      return false;
    }
    const res = this.reservations.get(reservationId);
    if (res === undefined || res.status !== "reserved") {
      return false;
    }
    res.status = "settled";
    const actual = roundInr4(actualInr);
    const bal = this.balances.get(this.balanceKey(res.userId, res.usageDate));
    if (bal !== undefined) {
      bal.reservedInr = roundInr4(Math.max(0, bal.reservedInr - res.estimatedInr));
      bal.spentInr = roundInr4(bal.spentInr + actual);
    }
    return true;
  }

  release(reservationId: string): boolean {
    const res = this.reservations.get(reservationId);
    if (res === undefined || res.status !== "reserved") {
      return false;
    }
    res.status = "released";
    const bal = this.balances.get(this.balanceKey(res.userId, res.usageDate));
    if (bal !== undefined) {
      bal.reservedInr = roundInr4(Math.max(0, bal.reservedInr - res.estimatedInr));
    }
    return true;
  }

  getPercentUsed(userId: string, policy: CreditPolicy): { readonly percentUsed: number } {
    if (!Number.isFinite(policy.dailyLimitInr) || policy.dailyLimitInr <= 0 || !isValidEpochMs(policy.nowMs)) {
      return { percentUsed: 100 };
    }
    const bal = this.balances.get(this.balanceKey(userId, utcDateKey(policy.nowMs)));
    if (bal === undefined) {
      return { percentUsed: 0 };
    }
    const total = roundInr4(bal.spentInr + bal.reservedInr);
    if (!Number.isFinite(total)) {
      return { percentUsed: 100 };
    }
    if (total <= 0) {
      return { percentUsed: 0 };
    }
    return { percentUsed: Math.min(100, (total / policy.dailyLimitInr) * 100) };
  }
}
