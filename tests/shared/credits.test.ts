import { describe, expect, it } from "vitest";
import rawFixtures from "../fixtures/schema-cases.json" with { type: "json" };
import {
  InMemoryCreditLedger,
  evaluateCreditPolicy,
} from "../../src/worker/credits.js";

interface CreditPolicyCase {
  readonly name: string;
  readonly dailyLimitInr: number;
  readonly expiresAtIso: string;
  readonly nowIso: string;
  readonly allowed: boolean;
  readonly responseCode?: string;
}

const creditPolicyCases = (
  rawFixtures as { readonly creditPolicyCases: readonly CreditPolicyCase[] }
).creditPolicyCases;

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
});
