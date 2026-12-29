import { describe, expect, it } from "vitest";
import rawFixtures from "../fixtures/schema-cases.json" with { type: "json" };
import {
  InMemoryCreditLedger,
  evaluateCreditPolicy,
  roundInr4,
} from "../../src/worker/credits.js";

interface CreditPolicyCase {
  readonly name: string;
  readonly dailyLimitInr: number;
  readonly expiresAtIso: string;
  readonly nowIso: string;
  readonly allowed: boolean;
  readonly responseCode?: string;
}

interface CreditRoundingCase {
  readonly name: string;
  readonly input: number;
  readonly expected: number;
}

const fixtures = rawFixtures as {
  readonly creditPolicyCases: readonly CreditPolicyCase[];
  readonly creditRoundingCases: readonly CreditRoundingCase[];
};
const creditPolicyCases = fixtures.creditPolicyCases;
const creditRoundingCases = fixtures.creditRoundingCases;

describe("daily INR credit ledger and fail-closed expiry", () => {
  it("fails closed with 402 when daily limit or expiry is missing, invalid, or expired", () => {
    const now = Date.parse("2026-12-26T10:00:00Z");
    expect(evaluateCreditPolicy({ dailyLimitInr: 100, expiresAtIso: "", nowMs: now }).allowed).toBe(false);
    expect(evaluateCreditPolicy({ dailyLimitInr: 0, expiresAtIso: "2026-12-31T23:59:00+05:30", nowMs: now }).allowed).toBe(false);
    expect(evaluateCreditPolicy({ dailyLimitInr: 100, expiresAtIso: "2026-01-01T00:00:00Z", nowMs: now }).allowed).toBe(false);
    expect(evaluateCreditPolicy({ dailyLimitInr: 100, expiresAtIso: "2026-12-31T23:59:00+05:30", nowMs: now }).allowed).toBe(true);
  });

  it("matches shared credit policy edge fixtures and rejects non-finite nowMs", () => {
    for (const tc of creditPolicyCases) {
      const result = evaluateCreditPolicy({
        dailyLimitInr: tc.dailyLimitInr,
        expiresAtIso: tc.expiresAtIso,
        nowMs: Date.parse(tc.nowIso),
      });
      expect(result.allowed, tc.name).toBe(tc.allowed);
      if (!tc.allowed && tc.responseCode !== undefined) {
        expect(result.responseCode, tc.name).toBe(tc.responseCode);
      }
    }

    for (const badNowMs of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const check = evaluateCreditPolicy({
        dailyLimitInr: 100,
        expiresAtIso: "2026-12-31T23:59:00+05:30",
        nowMs: badNowMs,
      });
      expect(check.allowed).toBe(false);
      expect(check.responseCode).toBe("HOSTED_CREDITS_DISABLED");
    }

    const ledger = new InMemoryCreditLedger();
    expect(
      ledger.getPercentUsed("usr_1", {
        dailyLimitInr: 100,
        expiresAtIso: "2026-12-31T23:59:00+05:30",
        nowMs: Number.NaN,
      }).percentUsed,
    ).toBe(100);
  });

  it("enforces daily cap atomically and makes double settle/release safe no-ops", () => {
    const ledger = new InMemoryCreditLedger();
    const policy = {
      dailyLimitInr: 100,
      expiresAtIso: "2026-12-31T23:59:00+05:30",
      nowMs: Date.parse("2026-12-26T10:00:00Z"),
    };

    const r1 = ledger.reserve({ userId: "usr_1", estimatedInr: 60, policy });
    expect(r1.ok).toBe(true);
    const r2 = ledger.reserve({ userId: "usr_1", estimatedInr: 50, policy });
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.responseCode).toBe("DAILY_CREDIT_LIMIT_REACHED");
    }

    if (r1.ok) {
      expect(ledger.settle(r1.reservationId, 45)).toBe(true);
      expect(ledger.settle(r1.reservationId, 45)).toBe(false);
      expect(ledger.release(r1.reservationId)).toBe(false);
    }

    const status = ledger.getPercentUsed("usr_1", policy);
    expect(status.percentUsed).toBeCloseTo(45, 5);
  });

  it("exempts BYOK requests from credit reservation", () => {
    const ledger = new InMemoryCreditLedger();
    const res = ledger.reserve({
      userId: "usr_1",
      estimatedInr: 999,
      isByok: true,
      policy: {
        dailyLimitInr: 100,
        expiresAtIso: "2020-01-01T00:00:00Z",
        nowMs: Date.parse("2026-12-26T10:00:00Z"),
      },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.exempt).toBe(true);
    }
  });

  it("rejects NaN, Infinity, and negative amounts without poisoning balances or bypassing daily limits", () => {
    const ledger = new InMemoryCreditLedger();
    const policy = {
      dailyLimitInr: 100,
      expiresAtIso: "2026-12-31T23:59:00Z",
      nowMs: Date.parse("2026-12-26T10:00:00Z"),
    };

    for (const badAmount of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -5]) {
      const badReserve = ledger.reserve({ userId: "u_reserve", estimatedInr: badAmount, policy });
      expect(badReserve.ok).toBe(false);
      if (!badReserve.ok) {
        expect(badReserve.statusCode).toBe(400);
        expect(badReserve.responseCode).toBe("INVALID_CREDIT_AMOUNT");
      }
    }

    const afterReserveNan = ledger.reserve({ userId: "u_reserve", estimatedInr: 10_000, policy });
    expect(afterReserveNan.ok).toBe(false);
    if (!afterReserveNan.ok) {
      expect(afterReserveNan.statusCode).toBe(429);
      expect(afterReserveNan.responseCode).toBe("DAILY_CREDIT_LIMIT_REACHED");
    }
    expect(Number.isFinite(ledger.getPercentUsed("u_reserve", policy).percentUsed)).toBe(true);

    const validRes = ledger.reserve({ userId: "u_settle", estimatedInr: 10, policy });
    expect(validRes.ok).toBe(true);
    if (validRes.ok) {
      for (const badActual of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
        expect(ledger.settle(validRes.reservationId, badActual)).toBe(false);
      }
      // Reservation remains reserved and retryable after invalid settle attempts.
      expect(ledger.settle(validRes.reservationId, 12)).toBe(true);
    }

    const afterSettleNan = ledger.reserve({ userId: "u_settle", estimatedInr: 10_000, policy });
    expect(afterSettleNan.ok).toBe(false);
    if (!afterSettleNan.ok) {
      expect(afterSettleNan.statusCode).toBe(429);
      expect(afterSettleNan.responseCode).toBe("DAILY_CREDIT_LIMIT_REACHED");
    }
    expect(ledger.getPercentUsed("u_settle", policy).percentUsed).toBeCloseTo(12, 5);
  });

  it("rounds ledger totals to 4 decimals matching D1 ROUND(..., 4)", () => {
    const ledger = new InMemoryCreditLedger();
    const policy = {
      dailyLimitInr: 0.3,
      expiresAtIso: "2026-12-31T23:59:00Z",
      nowMs: Date.parse("2026-12-26T10:00:00Z"),
    };

    const r1 = ledger.reserve({ userId: "u_frac", estimatedInr: 0.1, policy });
    const r2 = ledger.reserve({ userId: "u_frac", estimatedInr: 0.1, policy });
    const r3 = ledger.reserve({ userId: "u_frac", estimatedInr: 0.1, policy });
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r3.ok).toBe(true);

    const r4 = ledger.reserve({ userId: "u_frac", estimatedInr: 0.0001, policy });
    expect(r4.ok).toBe(false);
    if (!r4.ok) {
      expect(r4.statusCode).toBe(429);
      expect(r4.responseCode).toBe("DAILY_CREDIT_LIMIT_REACHED");
    }

    if (r1.ok && r2.ok && r3.ok) {
      expect(ledger.release(r3.reservationId)).toBe(true);
      expect(ledger.settle(r1.reservationId, 0.05)).toBe(true);
      expect(ledger.settle(r2.reservationId, 0.05)).toBe(true);
    }

    // 0.1 spent out of 0.3 limit leaves 0.2 available.
    const r5 = ledger.reserve({ userId: "u_frac", estimatedInr: 0.2, policy });
    expect(r5.ok).toBe(true);
    expect(ledger.getPercentUsed("u_frac", policy).percentUsed).toBeCloseTo(100, 5);
  });

  it("matches shared fifth-decimal IEEE-754 rounding fixtures and allows 0.30005 against 0.3 limit", () => {
    for (const tc of creditRoundingCases) {
      expect(roundInr4(tc.input), tc.name).toBe(tc.expected);
    }

    const ledger = new InMemoryCreditLedger();
    const policy = {
      dailyLimitInr: 0.3,
      expiresAtIso: "2026-12-31T23:59:00Z",
      nowMs: Date.parse("2026-12-26T10:00:00Z"),
    };
    const res = ledger.reserve({ userId: "u_round_boundary", estimatedInr: 0.30005, policy });
    expect(res.ok).toBe(true);
  });

  it("fails closed without throwing RangeError on out-of-range finite epochs", () => {
    const ledger = new InMemoryCreditLedger();
    const extremeEpochs = [-1e16, 1e16, -8_640_000_000_000_001, 8_640_000_000_000_001];

    for (const nowMs of extremeEpochs) {
      const policy = {
        dailyLimitInr: 100,
        expiresAtIso: "2026-12-31T23:59:00Z",
        nowMs,
      };
      const check = evaluateCreditPolicy(policy);
      expect(check.allowed).toBe(false);
      expect(check.responseCode).toBe("HOSTED_CREDITS_DISABLED");

      const res = ledger.reserve({ userId: "u_epoch", estimatedInr: 1, policy });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.statusCode).toBe(402);
        expect(res.responseCode).toBe("HOSTED_CREDITS_DISABLED");
      }

      expect(ledger.getPercentUsed("u_epoch", policy).percentUsed).toBe(100);
    }
  });
});
