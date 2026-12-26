import { describe, expect, it } from "vitest";
import worker from "../../src/worker/index.js";

describe("worker CORS headers", () => {
  it("echoes allowed local/LAN origin only when ENVIRONMENT=development", async () => {
    const devRes = await worker.fetch(
      new Request("https://prismoar.simpnick6703.dpdns.org/api/health", {
        headers: { Origin: "http://192.168.1.25:5173" },
      }),
      { APP_ORIGIN: "https://prismoar.simpnick6703.dpdns.org", ENVIRONMENT: "development" },
    );
    expect(devRes.status).toBe(200);
    expect(devRes.headers.get("Access-Control-Allow-Origin")).toBe("http://192.168.1.25:5173");
    expect(devRes.headers.get("Access-Control-Allow-Credentials")).toBe("true");
    expect(devRes.headers.get("Vary")).toBe("Origin");

    const prodRes = await worker.fetch(
      new Request("https://prismoar.simpnick6703.dpdns.org/api/health", {
        headers: { Origin: "http://192.168.1.25:5173" },
      }),
      { APP_ORIGIN: "https://prismoar.simpnick6703.dpdns.org", ENVIRONMENT: "production" },
    );
    expect(prodRes.headers.get("Access-Control-Allow-Origin")).toBeNull();

    const tunnelRes = await worker.fetch(
      new Request("https://prismoar.simpnick6703.dpdns.org/api/health", {
        headers: { Origin: "https://tunnel.example.org" },
      }),
      {
        APP_ORIGIN: "https://prismoar.simpnick6703.dpdns.org",
        ENVIRONMENT: "production",
        CORS_ALLOWED_ORIGINS: "https://tunnel.example.org",
      },
    );
    expect(tunnelRes.headers.get("Access-Control-Allow-Origin")).toBe("https://tunnel.example.org");
  });

  it("answers OPTIONS preflight for allowed origins only", async () => {
    const okPreflight = await worker.fetch(
      new Request("https://prismoar.simpnick6703.dpdns.org/api/health", {
        method: "OPTIONS",
        headers: { Origin: "http://localhost:5173" },
      }),
      { APP_ORIGIN: "https://prismoar.simpnick6703.dpdns.org", ENVIRONMENT: "development" },
    );
    expect(okPreflight.status).toBe(204);
    expect(okPreflight.headers.get("Access-Control-Allow-Origin")).toBe("http://localhost:5173");
    expect(okPreflight.headers.get("X-Request-Id")).toBeTruthy();
    expect(okPreflight.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(okPreflight.headers.get("X-Frame-Options")).toBe("DENY");
    expect(okPreflight.headers.get("Content-Security-Policy")).toContain("default-src 'self'");

    const badPreflight = await worker.fetch(
      new Request("https://prismoar.simpnick6703.dpdns.org/api/health", {
        method: "OPTIONS",
        headers: { Origin: "http://localhost:5173" },
      }),
      { APP_ORIGIN: "https://prismoar.simpnick6703.dpdns.org", ENVIRONMENT: "production" },
    );
    expect(badPreflight.status).toBe(403);
    expect(badPreflight.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(badPreflight.headers.get("X-Request-Id")).toBeTruthy();
    expect(badPreflight.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(badPreflight.headers.get("X-Frame-Options")).toBe("DENY");
    expect(badPreflight.headers.get("Content-Security-Policy")).toContain("default-src 'self'");
  });
});
