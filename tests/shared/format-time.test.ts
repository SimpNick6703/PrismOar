import { describe, expect, it } from "vitest";
import { formatLocalDateTime, formatLocalTime, utcDateKey } from "../../src/shared/format-time.js";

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

  it("formats YYYY-MM-DD UTC date keys for server-side ledger partitioning", () => {
    expect(utcDateKey(Date.UTC(2026, 11, 26, 23, 59, 59))).toBe("2026-12-26");
    expect(utcDateKey(Date.UTC(2026, 0, 1, 0, 0, 0))).toBe("2026-01-01");
  });
});
