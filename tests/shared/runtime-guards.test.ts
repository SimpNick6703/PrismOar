import { describe, expect, it } from "vitest";
import outageStarter from "../../public/starters/outage-root-cause-lab.json";
import systemDesignStarter from "../../public/starters/system-design-tradeoffs.json";
import authEdgeStarter from "../../public/starters/auth-edge-security.json";
import { errorEnvelope, okEnvelope } from "../../src/shared/api-envelope.js";
import {
  asNonEmptyString,
  asTrimmedString,
  isApiScalar,
  isNullableNumber,
  isNullableString,
  isRecord,
  parseApiEnvelope,
  parseApiErrorDetail,
  parseArray,
  parseBoolean,
  parseCartridgeBundle,
  parseFiniteNumber,
  parseLiteral,
  parseRecord,
  parseString,
} from "../../src/shared/runtime-guards.js";

const VALID_BUNDLE = {
  id: "starter-test",
  title: "Outage Root Cause Lab",
  mode: "diagnose",
  graph: {
    nodes: [
      { id: "n1", label: "Start", kind: "start" },
      { id: "n2", label: "Goal", kind: "goal" },
    ],
    edges: [{ src: "n1", dst: "n2", label: "investigate", probability: 0.8 }],
  },
  files: [{ path: "notes/readme.md", content: "# Hello\n" }],
};

describe("primitive and structural runtime guards", () => {
  it("validates records, primitives, nullable types, literals, and arrays", () => {
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord(null)).toBe(false);
    expect(isRecord([])).toBe(false);
    expect(parseRecord({ ok: true })).toEqual({ ok: true });
    expect(parseRecord("not-object")).toBeNull();

    expect(parseString("hello")).toBe("hello");
    expect(parseString(42)).toBeNull();

    expect(asTrimmedString("  hello  ")).toBe("hello");
    expect(asTrimmedString("   ")).toBe("");
    expect(asTrimmedString(42)).toBe("");
    expect(asTrimmedString(null)).toBe("");

    expect(asNonEmptyString("  hello  ")).toBe("  hello  ");
    expect(asNonEmptyString("   ")).toBeUndefined();
    expect(asNonEmptyString("")).toBeUndefined();
    expect(asNonEmptyString(42)).toBeUndefined();

    expect(parseFiniteNumber(12.5)).toBe(12.5);
    expect(parseFiniteNumber(Number.NaN)).toBeNull();
    expect(parseFiniteNumber(Number.POSITIVE_INFINITY)).toBeNull();
    expect(parseFiniteNumber("12")).toBeNull();

    expect(parseBoolean(true)).toBe(true);
    expect(parseBoolean("true")).toBeNull();

    expect(isNullableString(null)).toBe(true);
    expect(isNullableString("ok")).toBe(true);
    expect(isNullableString(123)).toBe(false);

    expect(isNullableNumber(null)).toBe(true);
    expect(isNullableNumber(0)).toBe(true);
    expect(isNullableNumber(Number.NaN)).toBe(false);
    expect(isNullableNumber("0")).toBe(false);

    expect(isApiScalar("x")).toBe(true);
    expect(isApiScalar(1)).toBe(true);
    expect(isApiScalar(false)).toBe(true);
    expect(isApiScalar(null)).toBe(true);
    expect(isApiScalar({})).toBe(false);
    expect(isApiScalar(Number.NaN)).toBe(false);

    const parseMode = parseLiteral("a", "b");
    expect(parseMode("a")).toBe("a");
    expect(parseMode("c")).toBeNull();
    expect(parseMode(1)).toBeNull();

    const parseStrings = parseArray(parseString);
    expect(parseStrings(["x", "y"])).toEqual(["x", "y"]);
    expect(parseStrings(["x", 1])).toBeNull();
    expect(parseStrings("nope")).toBeNull();
  });

  it("validates ApiErrorDetail objects and rejects malformed error payloads", () => {
    expect(parseApiErrorDetail({ code: "BAD", retryable: false })).toEqual({
      code: "BAD",
      retryable: false,
    });
    expect(
      parseApiErrorDetail({
        code: "RATE_LIMITED",
        retryable: true,
        details: { retryAfter: 30, reason: "quota", active: true, extra: null },
      }),
    ).toEqual({
      code: "RATE_LIMITED",
      retryable: true,
      details: { retryAfter: 30, reason: "quota", active: true, extra: null },
    });
    expect(parseApiErrorDetail({ code: 123, retryable: false })).toBeNull();
    expect(parseApiErrorDetail({ code: "BAD", retryable: false, details: { nested: {} } })).toBeNull();
  });
});

describe("parseApiEnvelope", () => {
  const parsePayload = (value: unknown): { readonly status: "ok" } | null => {
    const rec = parseRecord(value);
    if (rec === null || rec["status"] !== "ok") return null;
    return { status: "ok" };
  };

  it("accepts valid success and error envelopes", () => {
    const okEnv = okEnvelope({
      requestId: "req-12345678",
      data: { status: "ok" as const },
      message: "Healthy",
    });
    expect(parseApiEnvelope(okEnv, parsePayload)).toEqual(okEnv);

    const errEnv = errorEnvelope({
      requestId: "req-12345678",
      statusCode: 400,
      responseCode: "BAD_REQUEST",
      message: "Invalid input.",
      retryable: false,
    });
    expect(parseApiEnvelope(errEnv, parsePayload)).toEqual(errEnv);
  });

  it("rejects malformed envelopes and mismatched data payloads", () => {
    expect(parseApiEnvelope(null, parsePayload)).toBeNull();
    expect(parseApiEnvelope([], parsePayload)).toBeNull();
    expect(parseApiEnvelope({ success: true }, parsePayload)).toBeNull();

    const wrongData = okEnvelope({
      requestId: "req-12345678",
      data: { status: "broken" },
      message: "Wrong shape",
    });
    expect(parseApiEnvelope(wrongData, parsePayload)).toBeNull();

    const nullSuccessData = {
      ...okEnvelope({
        requestId: "req-12345678",
        data: { status: "ok" as const },
        message: "Missing data",
      }),
      data: null,
    };
    expect(parseApiEnvelope(nullSuccessData, parsePayload)).toBeNull();

    const badError = {
      ...errorEnvelope({
        requestId: "req-12345678",
        statusCode: 500,
        responseCode: "ERR",
        message: "Broken error",
        retryable: false,
      }),
      error: "not-an-object",
    };
    expect(parseApiEnvelope(badError, parsePayload)).toBeNull();

    const successWithError = {
      ...okEnvelope({
        requestId: "req-12345678",
        data: { status: "ok" as const },
        message: "Contradictory success",
      }),
      error: { code: "CONFLICT", retryable: false },
    };
    expect(parseApiEnvelope(successWithError, parsePayload)).toBeNull();

    const errorWithNullDetail = {
      ...errorEnvelope({
        requestId: "req-12345678",
        statusCode: 400,
        responseCode: "BAD_REQUEST",
        message: "Missing error detail",
        retryable: false,
      }),
      error: null,
    };
    expect(parseApiEnvelope(errorWithNullDetail, parsePayload)).toBeNull();

    let parseDataCalls = 0;
    const countingParser = (value: unknown): { readonly status: "ok" } | null => {
      parseDataCalls += 1;
      return parsePayload(value);
    };

    const errorWithData = {
      ...errorEnvelope({
        requestId: "req-12345678",
        statusCode: 400,
        responseCode: "BAD_REQUEST",
        message: "Contradictory error with data",
        retryable: false,
      }),
      data: { status: "ok" as const },
    };
    expect(parseApiEnvelope(errorWithData, countingParser)).toBeNull();
    expect(parseDataCalls).toBe(0);

    const validErr = errorEnvelope({
      requestId: "req-12345678",
      statusCode: 422,
      responseCode: "VALIDATION_ERROR",
      message: "Invalid field.",
      retryable: false,
    });
    expect(parseApiEnvelope(validErr, countingParser)).toEqual(validErr);
    expect(parseDataCalls).toBe(0);
  });
});

describe("parseCartridgeBundle", () => {
  it("accepts valid cartridge bundles and all shipped starter JSON files", () => {
    expect(parseCartridgeBundle(VALID_BUNDLE)).toEqual(VALID_BUNDLE);
    for (const raw of [outageStarter, systemDesignStarter, authEdgeStarter]) {
      expect(parseCartridgeBundle(raw)).not.toBeNull();
    }
  });

  it("rejects structurally malformed and domain-invalid starter bundles", () => {
    expect(parseCartridgeBundle(null)).toBeNull();
    expect(parseCartridgeBundle({ ...VALID_BUNDLE, mode: "invalid_mode" })).toBeNull();
    expect(
      parseCartridgeBundle({
        ...VALID_BUNDLE,
        graph: {
          nodes: [{ id: "n1", label: "Start", kind: "start" }],
          edges: [{ src: "n1", dst: "missing", label: "dangling", probability: 0.5 }],
        },
      }),
    ).toBeNull();
    expect(
      parseCartridgeBundle({
        ...VALID_BUNDLE,
        graph: {
          nodes: [
            { id: "a", label: "A", kind: "start" },
            { id: "b", label: "B", kind: "step" },
          ],
          edges: [
            { src: "a", dst: "b", label: "ab", probability: 0.5 },
            { src: "b", dst: "a", label: "ba", probability: 0.5 },
          ],
        },
      }),
    ).toBeNull();
    expect(
      parseCartridgeBundle({
        ...VALID_BUNDLE,
        files: [{ path: "../secrets.txt", content: "bad" }],
      }),
    ).toBeNull();
  });
});
