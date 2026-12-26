import { describe, expect, it } from "vitest";
import {
  InMemoryCreditLedger,
  evaluateCreditPolicy,
  releaseCreditReservation,
  settleCreditReservation,
} from "../../src/worker/credits.js";
import { createSqliteD1, seedUserSession } from "../worker/helpers/sqlite-d1.js";

describe("daily INR credit ledger and fail-closed expiry", () => {
  it("fails closed with 402 when daily limit or expiry is missing, invalid, or expired", () => {
    const now = Date.parse("2026-12-26T10:00:00Z");
    expect(evaluateCreditPolicy({ dailyLimitInr: 100, expiresAtIso: "", nowMs: now }).allowed).toBe(false);
    expect(evaluateCreditPolicy({ dailyLimitInr: 0, expiresAtIso: "2026-12-31T23:59:00+05:30", nowMs: now }).allowed).toBe(false);
    expect(evaluateCreditPolicy({ dailyLimitInr: 100, expiresAtIso: "2026-01-01T00:00:00Z", nowMs: now }).allowed).toBe(false);
    expect(evaluateCreditPolicy({ dailyLimitInr: 100, expiresAtIso: "2026-12-31T23:59:00+05:30", nowMs: now }).allowed).toBe(true);
  });

  it("fails closed on non-finite nowMs, estimatedInr, and actualInr without poisoning balances", () => {
    const validNow = Date.parse("2026-12-26T10:00:00Z");
    const validPolicy = {
      dailyLimitInr: 100,
      expiresAtIso: "2026-12-31T23:59:00+05:30",
      nowMs: validNow,
    };

    for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const check = evaluateCreditPolicy({
        dailyLimitInr: 100,
        expiresAtIso: "2020-01-01T00:00:00Z",
        nowMs: badNow,
      });
      expect(check.allowed).toBe(false);
      expect(check.responseCode).toBe("HOSTED_CREDITS_DISABLED");
    }

    const ledger = new InMemoryCreditLedger();
    for (const badEst of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -5]) {
      const badRes = ledger.reserve({ userId: "usr_1", estimatedInr: badEst, policy: validPolicy });
      expect(badRes.ok).toBe(false);
      if (!badRes.ok) {
        expect(badRes.statusCode).toBe(402);
        expect(badRes.responseCode).toBe("HOSTED_CREDITS_DISABLED");
      }
    }

    // Balance must remain unpoisoned so subsequent reservations still enforce dailyLimitInr.
    const good = ledger.reserve({ userId: "usr_1", estimatedInr: 60, policy: validPolicy });
    expect(good.ok).toBe(true);
    const overLimit = ledger.reserve({ userId: "usr_1", estimatedInr: 50, policy: validPolicy });
    expect(overLimit.ok).toBe(false);
    if (!overLimit.ok) {
      expect(overLimit.responseCode).toBe("DAILY_CREDIT_LIMIT_REACHED");
    }

    if (good.ok) {
      expect(ledger.settle(good.reservationId, Number.NaN)).toBe(false);
      expect(ledger.settle(good.reservationId, Number.POSITIVE_INFINITY)).toBe(false);
      expect(ledger.settle(good.reservationId, -1)).toBe(false);
      // Reservation is still active and can still be settled with a valid amount.
      expect(ledger.settle(good.reservationId, 25)).toBe(true);
    }

    expect(ledger.getPercentUsed("usr_1", validPolicy).percentUsed).toBeCloseTo(25, 5);
    expect(
      ledger.getPercentUsed("usr_1", { ...validPolicy, nowMs: Number.NaN }).percentUsed,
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

  it("guards D1 settle and release transitions so duplicate calls leave balances unchanged", async () => {
    const db = createSqliteD1();
    try {
      const now = 1_700_000_000_000;
      const usageDate = "2026-12-26";
      const session = await seedUserSession(db, { nowMs: now });

      await db.batch([
        db
          .prepare(
            `INSERT INTO credit_balances (user_id, usage_date, spent_inr, reserved_inr, updated_at)
             VALUES (?1, ?2, 0, 1.0, ?3)`,
          )
          .bind(session.userId, usageDate, now),
        db
          .prepare(
            `INSERT INTO credit_reservations (id, user_id, usage_date, estimated_inr, status, expires_at, created_at)
             VALUES ('res_settle', ?1, ?2, 0.5, 'reserved', ?3, ?4)`,
          )
          .bind(session.userId, usageDate, now + 60_000, now),
        db
          .prepare(
            `INSERT INTO credit_reservations (id, user_id, usage_date, estimated_inr, status, expires_at, created_at)
             VALUES ('res_release', ?1, ?2, 0.5, 'reserved', ?3, ?4)`,
          )
          .bind(session.userId, usageDate, now + 60_000, now),
      ]);

      expect(
        await settleCreditReservation(db, {
          reservationId: "res_settle",
          userId: session.userId,
          usageDate,
          estimatedInr: 0.5,
          actualInr: 0.25,
          nowMs: now + 100,
        }),
      ).toBe(true);
      // Duplicate settle and release on already-settled reservation must be no-ops.
      expect(
        await settleCreditReservation(db, {
          reservationId: "res_settle",
          userId: session.userId,
          usageDate,
          estimatedInr: 0.5,
          actualInr: 0.25,
          nowMs: now + 200,
        }),
      ).toBe(false);
      expect(
        await releaseCreditReservation(db, {
          reservationId: "res_settle",
          userId: session.userId,
          usageDate,
          estimatedInr: 0.5,
          nowMs: now + 300,
        }),
      ).toBe(false);

      expect(
        await releaseCreditReservation(db, {
          reservationId: "res_release",
          userId: session.userId,
          usageDate,
          estimatedInr: 0.5,
          nowMs: now + 400,
        }),
      ).toBe(true);
      // Duplicate release must be a no-op.
      expect(
        await releaseCreditReservation(db, {
          reservationId: "res_release",
          userId: session.userId,
          usageDate,
          estimatedInr: 0.5,
          nowMs: now + 500,
        }),
      ).toBe(false);

      const bal = await db
        .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = ?1 AND usage_date = ?2`)
        .bind(session.userId, usageDate)
        .first<{ spent_inr: number; reserved_inr: number }>();
      expect(bal?.spent_inr).toBeCloseTo(0.25, 5);
      expect(bal?.reserved_inr).toBeCloseTo(0, 5);
    } finally {
      db.close();
    }
  });
});
