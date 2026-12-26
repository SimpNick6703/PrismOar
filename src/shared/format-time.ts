type TimestampInput = Date | number | string;

const DATE_TIME_FORMATTER = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

const TIME_FORMATTER = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

function toValidDate(input: TimestampInput): Date | null {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return date;
}

/**
 * Formats a timestamp in the viewer's local system timezone (no hardcoded UTC or offset).
 *
 * Example:
 * ```ts
 * formatLocalDateTime("2026-12-26T06:30:00.000Z");
 * ```
 */
export function formatLocalDateTime(input: TimestampInput): string {
  const date = toValidDate(input);
  return date === null ? "--" : DATE_TIME_FORMATTER.format(date);
}

/**
 * Formats a clock time in the viewer's local system timezone (no hardcoded UTC or offset).
 *
 * Example:
 * ```ts
 * formatLocalTime(Date.now());
 * ```
 */
export function formatLocalTime(input: TimestampInput): string {
  const date = toValidDate(input);
  return date === null ? "--" : TIME_FORMATTER.format(date);
}

/**
 * Returns a YYYY-MM-DD UTC date key for server-side daily ledger partitioning.
 * Never use this for viewer-facing UI timestamps.
 *
 * Example:
 * ```ts
 * utcDateKey(Date.UTC(2026, 11, 26)); // "2026-12-26"
 * ```
 */
export function utcDateKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}
