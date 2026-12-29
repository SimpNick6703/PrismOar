import { describe, expect, it } from "vitest";
import {
  formatLocalDateTime,
  formatLocalTime,
  getLocalDateTimeCacheSize,
  utcDateKey,
} from "../../src/shared/format-time.js";

describe("format-time (system local timezone)", () => {
  it("formats epoch ms and ISO strings without hardcoding UTC or offsets", () => {
    const sampleIso = "2026-12-26T06:30:00.000Z";
    const sampleMs = Date.parse(sampleIso);

    const fromIso = formatLocalDateTime(sampleIso);
    const fromMs = formatLocalDateTime(sampleMs);
    expect(fromIso).toBe(fromMs);
    expect(fromIso.length).toBeGreaterThan(0);

    const timeOnly = formatLocalTime(sampleMs);
    expect(timeOnly.length).toBeGreaterThan(0);
    expect(fromIso).not.toMatch(/UTC$/i);
    expect(fromIso).not.toMatch(/\+05:30$/);
  });

  it("matches native Intl.DateTimeFormat with system default timezone", () => {
    const sample = new Date("2026-06-15T14:22:05.000Z");
    const expected = new Intl.DateTimeFormat(undefined, {
      year: "numeric",
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(sample);

    expect(formatLocalDateTime(sample)).toBe(expected);
  });

  it("returns fallback label for invalid timestamps", () => {
    expect(formatLocalDateTime("not-a-date")).toBe("--");
    expect(formatLocalDateTime(Number.NaN)).toBe("--");
  });

  it("caches repeated timestamps and bounds cache size to 512 entries", () => {
    const baseMs = Date.UTC(2025, 0, 1, 0, 0, 0);

    const first = formatLocalDateTime(baseMs);
    const sizeAfterFirst = getLocalDateTimeCacheSize();

    // Repeating the same epoch ms (as number, Date, or ISO string) must reuse the same entry.
    expect(formatLocalDateTime(baseMs)).toBe(first);
    expect(formatLocalDateTime(new Date(baseMs))).toBe(first);
    expect(formatLocalDateTime(new Date(baseMs).toISOString())).toBe(first);
    expect(getLocalDateTimeCacheSize()).toBe(sizeAfterFirst);

    // Insert 600 distinct timestamps and confirm the cache stays bounded at 512 entries.
    for (let i = 1; i <= 600; i += 1) {
      formatLocalDateTime(baseMs + i * 60_000);
    }
    expect(getLocalDateTimeCacheSize()).toBe(512);
    expect(formatLocalDateTime(baseMs)).toBe(first);
    expect(getLocalDateTimeCacheSize()).toBe(512);
  });

  it("formats UTC calendar date keys as YYYY-MM-DD for server-side ledger partitioning", () => {
    expect(utcDateKey(Date.UTC(2026, 0, 5, 0, 0, 0))).toBe("2026-01-05");
    expect(utcDateKey(Date.UTC(2026, 11, 31, 23, 59, 59))).toBe("2026-12-31");
  });

  it("handles out-of-range finite and non-finite epochs in utcDateKey without throwing RangeError", () => {
    for (const badMs of [
      -1e16,
      1e16,
      -8_640_000_000_000_001,
      8_640_000_000_000_001,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expect(() => utcDateKey(badMs)).not.toThrow();
      expect(utcDateKey(badMs)).toBe("1970-01-01");
    }
    expect(utcDateKey(8_640_000_000_000_000)).toBe("1970-01-01");
    expect(utcDateKey(-8_640_000_000_000_000)).toBe("1970-01-01");
    expect(utcDateKey(Date.parse("-000001-12-31T23:59:59.999Z"))).toBe("1970-01-01");
    expect(utcDateKey(Date.parse("+010000-01-01T00:00:00.000Z"))).toBe("1970-01-01");

    expect(utcDateKey(Date.parse("0000-01-01T00:00:00.000Z"))).toBe("0000-01-01");
    expect(utcDateKey(Date.parse("9999-12-31T23:59:59.999Z"))).toBe("9999-12-31");
  });
});
