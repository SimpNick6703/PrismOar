import { describe, expect, it } from "vitest";
import {
  DEFAULT_PLATFORM_OTLP_FIELDS,
  DEFAULT_USER_OTLP_FIELDS,
  isLangfuseOtlpUrl,
  normalizeOtlpAuthHeader,
  parseOtlpExportFields,
} from "../../src/shared/otlp-config.js";

describe("otlp-config shared helpers", () => {
  it("matches only exact langfuse.com hostnames and subdomains", () => {
    expect(isLangfuseOtlpUrl("https://cloud.langfuse.com/api/public/otel/v1/traces")).toBe(true);
    expect(isLangfuseOtlpUrl("https://hipaa.cloud.langfuse.com/api/public/otel/v1/traces")).toBe(true);
    expect(isLangfuseOtlpUrl("https://langfuse.com/api/public/otel/v1/traces")).toBe(true);
    expect(isLangfuseOtlpUrl("https://evil-langfuse.com/v1/traces")).toBe(false);
    expect(isLangfuseOtlpUrl("https://langfuse.com.evil.com/v1/traces")).toBe(false);
    expect(isLangfuseOtlpUrl("not-a-url")).toBe(false);
  });

  it("auto-prefixes Basic only for bare keys on Langfuse Authorization headers", () => {
    expect(
      normalizeOtlpAuthHeader(
        "https://hipaa.cloud.langfuse.com/api/public/otel/v1/traces",
        "Authorization",
        "cGstbGYtMTIzOnNrLWxmLTQ1Ng==",
      ),
    ).toEqual({ value: "Basic cGstbGYtMTIzOnNrLWxmLTQ1Ng==", normalized: true });

    expect(
      normalizeOtlpAuthHeader(
        "https://cloud.langfuse.com/api/public/otel/v1/traces",
        "Authorization",
        "Basic already-prefixed",
      ),
    ).toEqual({ value: "Basic already-prefixed", normalized: false });

    expect(
      normalizeOtlpAuthHeader(
        "https://cloud.langfuse.com/api/public/otel/v1/traces",
        "Authorization",
        "Bearer lf-token",
      ),
    ).toEqual({ value: "Bearer lf-token", normalized: false });

    expect(
      normalizeOtlpAuthHeader("https://api.axiom.co/v1/traces", "Authorization", "xaat-123"),
    ).toEqual({ value: "xaat-123", normalized: false });

    expect(
      normalizeOtlpAuthHeader(
        "https://cloud.langfuse.com/api/public/otel/v1/traces",
        "X-Custom-Key",
        "raw-key",
      ),
    ).toEqual({ value: "raw-key", normalized: false });

    expect(
      normalizeOtlpAuthHeader(
        "https://cloud.langfuse.com/api/public/otel/v1/traces",
        "Authorization",
        "Custom scheme value",
      ),
    ).toEqual({ value: "Custom scheme value", normalized: false });

    expect(
      normalizeOtlpAuthHeader(
        "https://cloud.langfuse.com/api/public/otel/v1/traces",
        "Authorization",
        "   ",
      ),
    ).toEqual({ value: "", normalized: false });
  });

  it("parses field toggles with scope-appropriate defaults", () => {
    expect(DEFAULT_PLATFORM_OTLP_FIELDS).toEqual({
      model: true,
      tokens: true,
      routing: true,
      content: true,
    });
    expect(DEFAULT_USER_OTLP_FIELDS).toEqual({
      model: true,
      tokens: true,
      routing: true,
      content: true,
    });
    expect(parseOtlpExportFields(null, DEFAULT_USER_OTLP_FIELDS)).toEqual(DEFAULT_USER_OTLP_FIELDS);
    expect(
      parseOtlpExportFields({ content: false, routing: false }, DEFAULT_PLATFORM_OTLP_FIELDS),
    ).toEqual({ model: true, tokens: true, routing: false, content: false });
    expect(parseOtlpExportFields("{invalid", DEFAULT_PLATFORM_OTLP_FIELDS)).toEqual(
      DEFAULT_PLATFORM_OTLP_FIELDS,
    );
  });
});
