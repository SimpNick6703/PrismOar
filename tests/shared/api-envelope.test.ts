import { describe, expect, it } from "vitest";
import {
  errorEnvelope,
  okEnvelope,
  resolveRequestId,
  type ApiEnvelope,
} from "../../src/shared/api-envelope.js";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe("api-envelope", () => {
  it("wraps success payloads in the standard ApiEnvelope", () => {
    const envelope: ApiEnvelope<{ readonly status: "ok" }> = okEnvelope({
      requestId: "req-12345678",
      data: { status: "ok" },
      message: "Service healthy.",
    });

    expect(envelope.success).toBe(true);
    expect(envelope.statusCode).toBe(200);
    expect(envelope.responseCode).toBe("OK");
    expect(envelope.message).toBe("Service healthy.");
    expect(envelope.requestId).toBe("req-12345678");
    expect(Number.isNaN(Date.parse(envelope.timestamp))).toBe(false);
    expect(envelope.data).toEqual({ status: "ok" });
    expect(envelope.error).toBeNull();
  });

  it("wraps errors with typed code, retryable flag, and null data", () => {
    const envelope = errorEnvelope({
      statusCode: 405,
      responseCode: "METHOD_NOT_ALLOWED",
      message: "Method not allowed.",
      requestId: "req-abcdefgh",
      retryable: false,
      details: { method: "TRACE" },
    });

    expect(envelope.success).toBe(false);
    expect(envelope.statusCode).toBe(405);
    expect(envelope.responseCode).toBe("METHOD_NOT_ALLOWED");
    expect(envelope.data).toBeNull();
    expect(envelope.error).toEqual({
      code: "METHOD_NOT_ALLOWED",
      retryable: false,
      details: { method: "TRACE" },
    });
  });

  it("preserves safe client X-Request-Id values and rejects unsafe ones", () => {
    expect(resolveRequestId("client_req-0123456789")).toBe("client_req-0123456789");
    expect(resolveRequestId(null)).toMatch(UUID_REGEX);
    expect(resolveRequestId("")).toMatch(UUID_REGEX);
    expect(resolveRequestId("short")).toMatch(UUID_REGEX);
    expect(resolveRequestId("bad\r\nX-Injected: 1")).toMatch(UUID_REGEX);
    expect(resolveRequestId("a".repeat(65))).toMatch(UUID_REGEX);
    expect(resolveRequestId("spaces are invalid")).toMatch(UUID_REGEX);
  });
});
