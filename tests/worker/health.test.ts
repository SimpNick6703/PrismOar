import { describe, expect, it } from "vitest";
import type { ApiEnvelope } from "../../src/shared/api-envelope.js";
import worker, { buildCspHeader } from "../../src/worker/index.js";

function assertSecurityHeaders(res: Response): void {
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(res.headers.get("X-Frame-Options")).toBe("DENY");
  expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("Permissions-Policy")).toContain("camera=()");
  const hsts = res.headers.get("Strict-Transport-Security") ?? "";
  expect(hsts).toBe("max-age=31536000; includeSubDomains");
  expect(hsts).not.toContain("preload");
  const csp = res.headers.get("Content-Security-Policy") ?? "";
  expect(csp).toContain("default-src 'self'");
  expect(csp).toContain("script-src 'self'");
  expect(csp).toContain("object-src 'none'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).not.toContain("unsafe-inline");
  expect(csp).not.toContain("unsafe-eval");
  expect(csp).not.toMatch(/connect-src[^;]*https:\s*(?:;|$)/);
}

describe("worker /api/health and shell guards", () => {
  it("returns 200 ApiEnvelope with generated X-Request-Id and security headers", async () => {
    const req = new Request("https://prismoar.example.com/api/health");
    const res = await worker.fetch(req);

    expect(res.status).toBe(200);
    assertSecurityHeaders(res);

    const requestId = res.headers.get("X-Request-Id");
    expect(requestId).toBeTruthy();

    const body = (await res.json()) as ApiEnvelope<{ readonly status: "ok" }>;
    expect(body.success).toBe(true);
    expect(body.statusCode).toBe(200);
    expect(body.responseCode).toBe("OK");
    expect(body.requestId).toBe(requestId);
    expect(body.data).toEqual({ status: "ok" });
    expect(body.error).toBeNull();
  });

  it("echoes a valid caller X-Request-Id and replaces malformed ones", async () => {
    const goodRes = await worker.fetch(
      new Request("https://prismoar.example.com/api/health", {
        headers: { "X-Request-Id": "trace_req_123456" },
      }),
    );
    expect(goodRes.headers.get("X-Request-Id")).toBe("trace_req_123456");

    const badRes = await worker.fetch(
      new Request("https://prismoar.example.com/api/health", {
        headers: { "X-Request-Id": "x;alert(1)" },
      }),
    );
    const badId = badRes.headers.get("X-Request-Id");
    expect(badId).not.toBe("x;alert(1)");
    expect(badId).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it("returns 405 METHOD_NOT_ALLOWED for TRACE and mutating methods on /api/health", async () => {
    const traceReq = new Request("https://prismoar.example.com/api/health", {
      method: "GET",
    });
    Object.defineProperty(traceReq, "method", { value: "TRACE" });

    const requests: readonly Request[] = [
      traceReq,
      ...(["POST", "PUT", "PATCH", "DELETE"] as const).map(
        (method) => new Request("https://prismoar.example.com/api/health", { method }),
      ),
    ];

    for (const req of requests) {
      const res = await worker.fetch(req);
      expect(res.status).toBe(405);
      expect(res.headers.get("Allow")).toBe("GET, HEAD");
      assertSecurityHeaders(res);
      const body = (await res.json()) as ApiEnvelope<null>;
      expect(body.success).toBe(false);
      expect(body.responseCode).toBe("METHOD_NOT_ALLOWED");
      expect(body.requestId).toBe(res.headers.get("X-Request-Id"));
    }
  });

  it("returns 404 NOT_FOUND ApiEnvelope for unknown /api/* paths", async () => {
    const res = await worker.fetch(
      new Request("https://prismoar.example.com/api/unknown-route"),
    );
    expect(res.status).toBe(404);
    assertSecurityHeaders(res);
    const body = (await res.json()) as ApiEnvelope<null>;
    expect(body.success).toBe(false);
    expect(body.statusCode).toBe(404);
    expect(body.responseCode).toBe("NOT_FOUND");
    expect(body.data).toBeNull();
  });

  it("returns 200 with zero body on HEAD /api/health", async () => {
    const res = await worker.fetch(
      new Request("https://prismoar.example.com/api/health", { method: "HEAD" }),
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
    assertSecurityHeaders(res);
    expect(res.headers.get("X-Request-Id")).toBeTruthy();
  });

  it("handles unknown non-API paths without wildcard CORS", async () => {
    const res = await worker.fetch(
      new Request("https://prismoar.example.com/api/health", {
        headers: { Origin: "https://evil.example.com" },
      }),
    );
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("returns 405 with security headers and X-Request-Id for TRACK and CONNECT", async () => {
    for (const method of ["TRACK", "CONNECT"] as const) {
      const req = new Request("https://prismoar.example.com/api/health", { method: "GET" });
      Object.defineProperty(req, "method", { value: method });
      const res = await worker.fetch(req);
      expect(res.status).toBe(405);
      expect(res.headers.get("Allow")).toBe("GET, HEAD");
      assertSecurityHeaders(res);
      const body = (await res.json()) as ApiEnvelope<null>;
      expect(body.responseCode).toBe("METHOD_NOT_ALLOWED");
      expect(body.requestId).toBe(res.headers.get("X-Request-Id"));
    }
  });

  it("returns cached default CSP when no extra origins are provided and joins custom origins", () => {
    const defaultA = buildCspHeader();
    const defaultB = buildCspHeader([]);
    expect(defaultA).toBe(defaultB);
    expect(defaultA).toContain("connect-src 'self';");

    const custom = buildCspHeader(["https://api.example.com"]);
    expect(custom).toContain("connect-src 'self' https://api.example.com;");
    expect(custom).toContain("default-src 'self'");
    expect(custom).toContain("form-action 'self'");
  });
});
