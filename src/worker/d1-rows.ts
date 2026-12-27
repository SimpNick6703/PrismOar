import type { Parser } from "../shared/runtime-guards.js";

/**
 * Extracts and validates typed rows from a D1 batch result using a runtime parser.
 * Malformed rows are dropped instead of cast unsafely.
 */
export function readBatchRows<T>(
  result: D1Result<unknown> | undefined,
  parseRow: Parser<T>,
): readonly T[] {
  const rawRows = result?.results;
  if (!Array.isArray(rawRows) || rawRows.length === 0) {
    return [];
  }
  const rows: T[] = [];
  for (const rawRow of rawRows) {
    const parsed = parseRow(rawRow);
    if (parsed !== null) {
      rows.push(parsed);
    }
  }
  return rows;
}
