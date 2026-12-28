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

const MAX_DATE_TIME_CACHE_ENTRIES = 512;
const dateTimeCache = new Map<number, string>();

/**
 * Formats a timestamp in the viewer's local system timezone (no hardcoded UTC or offset).
 * Caches formatted values by epoch milliseconds with a bounded FIFO cache to avoid
 * repeated Intl.DateTimeFormat formatting during frequent UI re-renders.
 *
 * Example:
 * ```ts
 * formatLocalDateTime("2026-12-26T06:30:00.000Z");
 * ```
 */
export function formatLocalDateTime(input: TimestampInput): string {
  const date = toValidDate(input);
  if (date === null) {
    return "--";
  }
  const epochMs = date.getTime();
  const cached = dateTimeCache.get(epochMs);
  if (cached !== undefined) {
    return cached;
  }
  const formatted = DATE_TIME_FORMATTER.format(date);
  if (dateTimeCache.size >= MAX_DATE_TIME_CACHE_ENTRIES) {
    const oldestKey = dateTimeCache.keys().next().value;
    if (oldestKey !== undefined) {
      dateTimeCache.delete(oldestKey);
    }
  }
  dateTimeCache.set(epochMs, formatted);
  return formatted;
}

/**
 * Returns the current number of cached entries in the bounded formatLocalDateTime cache.
 */
export function getLocalDateTimeCacheSize(): number {
  return dateTimeCache.size;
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

export const MAX_SAFE_DATE_EPOCH_MS = 8_640_000_000_000_000;

/**
 * Returns true only when epochMs is finite and within JavaScript Date safe bounds.
 */
export function isValidEpochMs(epochMs: number): boolean {
  return Number.isFinite(epochMs) && Math.abs(epochMs) <= MAX_SAFE_DATE_EPOCH_MS;
}

/**
 * Formats an epoch millisecond timestamp as a canonical YYYY-MM-DD UTC date key
 * for server-side daily ledger partitioning (`usage_date`). Never use for UI display.
 */
export function utcDateKey(nowMs: number): string {
  if (!isValidEpochMs(nowMs)) {
    return "1970-01-01";
  }
  const date = new Date(nowMs);
  const year = date.getUTCFullYear();
  if (year < 0 || year > 9999) {
    return "1970-01-01";
  }
  const yyyy = String(year).padStart(4, "0");
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}
