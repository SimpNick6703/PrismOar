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

function utcDateKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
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
  if (!Number.isFinite(policy.nowMs)) {
    return { allowed: false, responseCode: "HOSTED_CREDITS_DISABLED" };
  }
  if (policy.expiresAtIso.trim().length === 0) {
    return { allowed: false, responseCode: "HOSTED_CREDITS_DISABLED" };
  }
  const expiresMs = Date.parse(policy.expiresAtIso);
  if (Number.isNaN(expiresMs)) {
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
    const estimated = input.estimatedInr;
    const usageDate = utcDateKey(input.policy.nowMs);
    const bKey = this.balanceKey(input.userId, usageDate);
    const bal = this.balances.get(bKey) ?? { spentInr: 0, reservedInr: 0 };

    if (
      !Number.isFinite(bal.spentInr) ||
      !Number.isFinite(bal.reservedInr) ||
      bal.spentInr + bal.reservedInr + estimated > input.policy.dailyLimitInr
    ) {
      return {
        ok: false,
        statusCode: 429,
        responseCode: "DAILY_CREDIT_LIMIT_REACHED",
      };
    }

    bal.reservedInr += estimated;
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
    const bal = this.balances.get(this.balanceKey(res.userId, res.usageDate));
    if (bal !== undefined) {
      bal.reservedInr = Math.max(0, bal.reservedInr - res.estimatedInr);
      bal.spentInr += actualInr;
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
      bal.reservedInr = Math.max(0, bal.reservedInr - res.estimatedInr);
    }
    return true;
  }

  getPercentUsed(userId: string, policy: CreditPolicy): { readonly percentUsed: number } {
    if (!Number.isFinite(policy.dailyLimitInr) || policy.dailyLimitInr <= 0 || !Number.isFinite(policy.nowMs)) {
      return { percentUsed: 100 };
    }
    const bal = this.balances.get(this.balanceKey(userId, utcDateKey(policy.nowMs)));
    if (bal === undefined) {
      return { percentUsed: 0 };
    }
    const total = bal.spentInr + bal.reservedInr;
    if (!Number.isFinite(total)) {
      return { percentUsed: 100 };
    }
    if (total <= 0) {
      return { percentUsed: 0 };
    }
    return { percentUsed: Math.min(100, (total / policy.dailyLimitInr) * 100) };
  }
}
