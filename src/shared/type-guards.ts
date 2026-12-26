/**
 * Shared runtime type-guard and parsing helpers for untrusted JSON payloads.
 */

/**
 * Narrows an unknown value to a plain object record (excluding null and arrays).
 *
 * Example:
 * ```ts
 * const body = asRecord(await request.json());
 * ```
 */
export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Extracts a trimmed string from an unknown value, returning "" for non-strings.
 *
 * Example:
 * ```ts
 * const title = asString(body?.["title"]);
 * ```
 */
export function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Returns the original string when it contains non-whitespace characters,
 * or undefined otherwise.
 *
 * Example:
 * ```ts
 * const displayName = asNonEmptyString(raw["name"]);
 * ```
 */
export function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}
