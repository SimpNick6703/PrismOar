import { errorEnvelope, type ApiEnvelope } from "../../../shared/api-envelope.js";
import { parseRecord } from "../../../shared/runtime-guards.js";
import { jsonResponse, type AppContext } from "../../http-utils.js";
import {
  D1IdempotencyStore,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  withIdempotency,
} from "../../idempotency.js";

export const THIRTY_DAYS_MS = 30 * 86_400_000;
export const FIFTEEN_DAYS_MS = 15 * 86_400_000;
export const TWENTY_FOUR_HOURS_MS = 86_400_000;
export const VALID_PLAN_TIERS = new Set<string>(["payg", "pro", "growth", "business", "custom"]);

export function parseJsonRecord(rawText: string): Record<string, unknown> | null {
  if (rawText.trim().length === 0) {
    return null;
  }
  try {
    return parseRecord(JSON.parse(rawText));
  } catch {
    return null;
  }
}

export type OptionalJsonRecordResult =
  | { readonly kind: "empty" }
  | { readonly kind: "ok"; readonly record: Record<string, unknown> }
  | { readonly kind: "invalid" };

/**
 * Strictly parses an optional JSON object body, distinguishing empty or whitespace-only
 * bodies from malformed JSON or non-object JSON values.
 */
export function parseOptionalJsonRecord(rawText: string): OptionalJsonRecordResult {
  if (rawText.trim().length === 0) {
    return { kind: "empty" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch {
    return { kind: "invalid" };
  }
  const record = parseRecord(parsed);
  if (record === null) {
    return { kind: "invalid" };
  }
  return { kind: "ok", record };
}

export async function runWithOptionalIdempotency(
  c: AppContext,
  db: D1Database,
  userId: string,
  scope: string,
  payloadJson: string,
  handler: () => Promise<ApiEnvelope<unknown>>,
): Promise<Response> {
  const requestId = c.get("requestId");
  const rawKey = (c.req.header("Idempotency-Key") ?? "").trim();
  if (rawKey.length === 0) {
    const envelope = await handler();
    return jsonResponse(envelope.requestId, envelope);
  }
  if (rawKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    return jsonResponse<null>(
      requestId,
      errorEnvelope({
        requestId,
        statusCode: 400,
        responseCode: "INVALID_IDEMPOTENCY_KEY",
        message: `Idempotency-Key must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters.`,
        retryable: false,
      }),
    );
  }
  const store = new D1IdempotencyStore(db);
  const result = await withIdempotency<unknown>(
    store,
    {
      scope,
      userId,
      key: rawKey,
      payloadJson,
      requestId,
    },
    parseRecord,
    handler,
  );
  return jsonResponse(result.envelope.requestId, result.envelope);
}
