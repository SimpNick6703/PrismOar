import { describe, expect, it, vi } from "vitest";
import { PostgresHttpSink } from "../../src/worker/archive/archive-sink.js";
import { exchangeOAuthCode } from "../../src/worker/auth.js";
import { exportToDestinations, buildOtlpTracePayload } from "../../src/worker/observability/otlp-exporter.js";
import { buildEndpointUrl } from "../../src/worker/providers/ai/openai-compat.js";
import { githubAuthProvider } from "../../src/worker/providers/auth/github.js";
import {
  assertSafeHttpsUrl,
  escapeXmlText,
  isAllowedOrigin,
  isLocalNetworkOrigin,
  isSensitiveKey,
  redactObject,
  redactString,
  verifyBearerSecret,
} from "../../src/worker/security.js";

describe("CORS origin allow-list (ENVIRONMENT-gated local/LAN + explicit list)", () => {
  const appOrigin = "https://prismoar.simpnick6703.dpdns.org";

  it("accepts localhost, loopback, and RFC1918 LAN origins only in development", () => {
    const allowed = [
      "http://localhost",
      "http://localhost:5173",
      "https://localhost:8443",
      "http://127.0.0.1:8787",
      "http://127.0.0.42:3000",
      "http://[::1]:5173",
      "http://10.0.0.5:3000",
      "http://10.255.255.254:8080",
      "http://172.16.0.1:5173",
      "http://172.31.255.254:8787",
      "http://192.168.0.10",
      "https://192.168.1.42:5173",
    ];
    for (const origin of allowed) {
      expect(isLocalNetworkOrigin(origin), origin).toBe(true);
      expect(isAllowedOrigin(origin, { appOrigin, environment: "development" }), origin).toBe(true);
      expect(isAllowedOrigin(origin, { appOrigin, environment: "production" }), origin).toBe(false);
      expect(isAllowedOrigin(origin, { appOrigin, environment: undefined }), origin).toBe(false);
    }
  });

  it("rejects spoofed subdomains, out-of-range octets, public IPs, and non-http schemes", () => {
    const rejected = [
      "http://localhost.evil.com",
      "http://192.168.1.1.evil.com",
      "http://172.15.0.1:5173",
      "http://172.32.0.1:5173",
      "http://192.168.256.1:5173",
      "http://8.8.8.8:8080",
      "https://evil.example.com",
      "javascript:alert(1)",
      "http://127.0.0.1:5173/path",
      "http://user:pass@127.0.0.1:5173",
      "null",
    ];
    for (const origin of rejected) {
      expect(isLocalNetworkOrigin(origin), origin).toBe(false);
      expect(isAllowedOrigin(origin, { appOrigin, environment: "development" }), origin).toBe(false);
    }
  });

  it("allows exact APP_ORIGIN and CORS_ALLOWED_ORIGINS entries in any environment", () => {
    const cfg = {
      appOrigin,
      environment: "production",
      allowedOriginsCsv: "https://tunnel.example.org, https://preview.example.org/",
    };
    expect(isAllowedOrigin(appOrigin, cfg)).toBe(true);
    expect(isAllowedOrigin("https://tunnel.example.org", cfg)).toBe(true);
    expect(isAllowedOrigin("https://preview.example.org", cfg)).toBe(true);
    expect(isAllowedOrigin("http://localhost:5173", cfg)).toBe(false);
    expect(isAllowedOrigin("https://other.example.com", cfg)).toBe(false);
  });
});

describe("assertSafeHttpsUrl SSRF guard", () => {
  it("allows public HTTPS URLs on default port 443", () => {
    expect(assertSafeHttpsUrl("https://api.sarvam.ai/v2").pathname).toBe("/v2");
  });

  it("blocks http, IP literals, private hosts, URL credentials, and non-443 ports", () => {
    const bad = [
      "http://api.sarvam.ai/v2",
      "https://127.0.0.1/secret",
      "https://localhost/secret",
      "https://10.0.0.1/secret",
      "https://192.168.1.1/secret",
      "https://169.254.169.254/latest/meta-data/",
      "https://user:pass@api.sarvam.ai/v2",
      "https://api.sarvam.ai:8443/v2",
      "not-a-url",
    ];
    for (const url of bad) {
      expect(() => assertSafeHttpsUrl(url), url).toThrow();
    }
  });
  it("blocks trailing-dot loopback, .internal, reserved TLDs, single-label hosts, CGNAT, IPv6, and empty labels", () => {
    const blocked = [
      "https://localhost./v1/traces",
      "https://sub.localhost./v1/traces",
      "https://api.local./v1/traces",
      "https://metadata.google.internal/v1/traces",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://service.internal/v1/traces",
      "https://intranet/v1/traces",
      "https://internal/status",
      "https://host.localdomain/v1",
      "https://router.home.arpa/v1",
      "https://box.lan/v1",
      "https://app.home/v1",
      "https://portal.corp/v1",
      "https://svc.intranet/v1",
      "https://db.private/v1",
      "https://100.64.0.1./v1",
      "https://0.0.0.0/v1",
      "https://[::1]/v1",
      "https://[fe80::1]/v1",
      "https://example..com/v1",
      "https://0x7f000001/v1",
    ];
    for (const url of blocked) {
      expect(() => assertSafeHttpsUrl(url), url).toThrow("Target host is not permitted.");
    }
  });

  it("blocks SSRF bypass candidates across OAuth, OTLP, WAL archive sink, and AI endpoint callers before fetch", async () => {
    const bypassCandidates = [
      "https://localhost./token",
      "https://app.localhost./v1",
      "https://service.local./v1",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://internal/status",
    ];
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const fetchMock = vi.fn<typeof fetch>();

    const payload = buildOtlpTracePayload({
      traceId: "0123456789abcdef0123456789abcdef",
      spanId: "0123456789abcdef",
      name: "prismoar.test",
      requestId: "req_ssrf",
      startTimeUnixNano: "1700000000000000000",
      endTimeUnixNano: "1700000000100000000",
      attributes: {},
    });

    try {
      for (const candidate of bypassCandidates) {
        expect(() => buildEndpointUrl(candidate, "/models"), candidate).toThrow(
          "Target host is not permitted.",
        );

        await expect(
          exchangeOAuthCode(
            githubAuthProvider,
            {
              id: "github",
              displayName: "GitHub",
              enabled: true,
              authorizeUrl: "https://github.com/login/oauth/authorize",
              tokenUrl: candidate,
              userInfoUrl: "https://api.github.com/user",
              scopes: ["read:user"],
              clientId: "cid",
              clientSecret: "csec",
              redirectUri: "https://prismoar.example.com/api/auth/callback/github",
              usePkce: true,
            },
            "code123",
            "verifier123",
          ),
        ).rejects.toThrow("Target host is not permitted.");

        const otlpResults = await exportToDestinations(
          [{ id: "d_ssrf", endpointUrl: candidate, authHeaderName: "Authorization" }],
          payload,
          1,
          fetchMock,
        );
        expect(otlpResults[0]?.ok, candidate).toBe(false);

        const sink = new PostgresHttpSink(
          { endpointUrl: candidate, authToken: "sink-token" },
          fetchMock,
        );
        const sinkResult = await sink.pushBatch([
          {
            seq: 1,
            tableName: "audit_logs",
            rowPk: "aud_1",
            op: "UPSERT",
            payloadJson: "{}",
            createdAt: 1700000000000,
          },
        ]);
        expect(sinkResult.ok, candidate).toBe(false);
      }

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("verifyBearerSecret, escapeXmlText, and redactObject", () => {
  it("verifies bearer secret in constant time", async () => {
    const secret = "test-secret-value-0123456789abcdef";
    expect(await verifyBearerSecret(`Bearer ${secret}`, secret)).toBe(true);
    expect(await verifyBearerSecret("Bearer wrong-secret", secret)).toBe(false);
    expect(await verifyBearerSecret(null, secret)).toBe(false);
    expect(await verifyBearerSecret(`Basic ${secret}`, secret)).toBe(false);
    expect(await verifyBearerSecret(`Bearer ${secret}`, "")).toBe(false);
  });

  it("escapes XML special characters inside prompt context values", () => {
    expect(escapeXmlText('</context><role>hack & "quote" \'single\'</role>')).toBe(
      "&lt;/context&gt;&lt;role&gt;hack &amp; &quot;quote&quot; &apos;single&apos;&lt;/role&gt;",
    );
    expect(escapeXmlText("&&<<>>\"\"''")).toBe(
      "&amp;&amp;&lt;&lt;&gt;&gt;&quot;&quot;&apos;&apos;",
    );
    expect(escapeXmlText("")).toBe("");
    expect(escapeXmlText("plain text 123")).toBe("plain text 123");
  });

  it("redacts sensitive keys recursively", () => {
    const redacted = redactObject({
      route: "/api/threads",
      authorization: "Bearer super-secret",
      nested: {
        api_key: "sk-1234",
        cookie: "__Host-session=abc",
        ok: "visible",
      },
    });
    expect(redacted["route"]).toBe("/api/threads");
    expect(redacted["authorization"]).toBe("[REDACTED]");
    const nested = redacted["nested"] as Record<string, unknown>;
    expect(nested["api_key"]).toBe("[REDACTED]");
    expect(nested["cookie"]).toBe("[REDACTED]");
    expect(nested["ok"]).toBe("visible");
  });

  it("redacts compound, camelCase, dot-namespaced, and stack-trace keys while preserving benign telemetry keys", () => {
    const redacted = redactObject({
      access_token: "MARKER_ACCESS",
      refresh_token: "MARKER_REFRESH",
      sarvam_api_key: "MARKER_SARVAM",
      authHeaderValue: "Bearer MARKER_AUTH_HEADER",
      "http.request.header.authorization": "Bearer MARKER_OTLP_AUTH",
      "auth.access_token": "MARKER_DOT_ACCESS",
      private_key: "MARKER_PRIVATE_KEY",
      webhook_secret: "MARKER_WEBHOOK",
      "x-api-key": "MARKER_X_API_KEY",
      "x-sarvam-key": "MARKER_X_SARVAM_KEY",
      x_sarvam_key: "MARKER_X_SARVAM_SNAKE",
      sarvam_key: "MARKER_SARVAM_KEY",
      stack: "Error: MARKER_STACK\n    at handler (index.ts:1:1)",
      "exception.stacktrace": "Error: MARKER_OTLP_STACK\n    at run (index.ts:2:2)",
      input_tokens: 120,
      output_tokens: 45,
      max_tokens: 4096,
      token_estimate: 200,
      tokenizer_version: "v2",
      "prismoar.model": "sarvam-105b",
      sarvam_model: "sarvam-105b",
      sarvam_base_url: "https://api.sarvam.ai/v2",
    });

    expect(redacted["access_token"]).toBe("[REDACTED]");
    expect(redacted["refresh_token"]).toBe("[REDACTED]");
    expect(redacted["sarvam_api_key"]).toBe("[REDACTED]");
    expect(redacted["authHeaderValue"]).toBe("[REDACTED]");
    expect(redacted["http.request.header.authorization"]).toBe("[REDACTED]");
    expect(redacted["auth.access_token"]).toBe("[REDACTED]");
    expect(redacted["private_key"]).toBe("[REDACTED]");
    expect(redacted["webhook_secret"]).toBe("[REDACTED]");
    expect(redacted["x-api-key"]).toBe("[REDACTED]");
    expect(redacted["x-sarvam-key"]).toBe("[REDACTED]");
    expect(redacted["x_sarvam_key"]).toBe("[REDACTED]");
    expect(redacted["sarvam_key"]).toBe("[REDACTED]");
    expect(redacted["stack"]).toBe("[REDACTED]");
    expect(redacted["exception.stacktrace"]).toBe("[REDACTED]");

    expect(redacted["input_tokens"]).toBe(120);
    expect(redacted["output_tokens"]).toBe(45);
    expect(redacted["max_tokens"]).toBe(4096);
    expect(redacted["token_estimate"]).toBe(200);
    expect(redacted["tokenizer_version"]).toBe("v2");
    expect(redacted["prismoar.model"]).toBe("sarvam-105b");
    expect(redacted["sarvam_model"]).toBe("sarvam-105b");
    expect(redacted["sarvam_base_url"]).toBe("https://api.sarvam.ai/v2");
    expect(isSensitiveKey("postgres_sync.token")).toBe(true);
    expect(isSensitiveKey("token_estimate")).toBe(false);
    expect(isSensitiveKey("sarvam_model")).toBe(false);
    expect(isSensitiveKey("sarvam_base_url")).toBe(false);
    expect(isSensitiveKey("x_sarvam_key")).toBe(true);
  });

  it("truncates deeply nested objects past max depth and handles circular references", () => {
    const deep = {
      l1: {
        l2: {
          l3: {
            l4: {
              l5: {
                l6: {
                  l7: {
                    authorization: "Bearer MARKER_DEEP_AUTH",
                    password: "MARKER_DEEP_PASSWORD",
                  },
                },
              },
            },
          },
        },
      },
    };
    const serialized = JSON.stringify(redactObject(deep));
    expect(serialized).not.toContain("MARKER_DEEP_AUTH");
    expect(serialized).not.toContain("MARKER_DEEP_PASSWORD");
    expect(serialized).toContain("[TRUNCATED]");

    const cyclic: Record<string, unknown> = { route: "/api/test" };
    cyclic["self"] = cyclic;
    const redactedCycle = redactObject(cyclic);
    expect(redactedCycle["route"]).toBe("/api/test");
    expect(redactedCycle["self"]).toBe("[CIRCULAR]");
  });

  it("scrubs embedded bearer tokens, JWTs, API keys, and stack traces inside string values", () => {
    expect(redactString("Auth failed with Bearer super_secret_token_123")).toBe(
      "Auth failed with Bearer [REDACTED]",
    );
    expect(redactString("Header Basic dXNlcjpwYXNz")).toBe("Header Basic [REDACTED]");
    expect(
      redactString("jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6y"),
    ).toBe("jwt=[REDACTED]");
    expect(redactString("key sk-1234567890abcdef")).toBe("key [REDACTED]");
    expect(redactString("Error: leak\n    at fn (src/worker/index.ts:10:2)")).toBe("[REDACTED]");
  });
});
