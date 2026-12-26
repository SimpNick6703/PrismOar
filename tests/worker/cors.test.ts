import { describe, expect, it } from "vitest";
import worker from "../../src/worker/index.js";

describe("worker CORS headers", () => {
  it("echoes allowed local/LAN origin with Vary: Origin and rejects public origins", async () => {
    const lanRes = await worker.fetch(
      new Request("https://prismoar.simpnick6703.dpdns.org/api/health", {
        headers: { Origin: "http://192.168.1.25:5173" },
      }),
      { APP_ORIGIN: "https://prismoar.simpnick6703.dpdns.org" },
    );
    expect(lanRes.status).toBe(200);
    expect(lanRes.headers.get("Access-Control-Allow-Origin")).toBe("http://192.168.1.25:5173");
    expect(lanRes.headers.get("Access-Control-Allow-Credentials")).toBe("true");
    expect(lanRes.headers.get("Vary")).toBe("Origin");

    const evilRes = await worker.fetch(
      new Request("https://prismoar.simpnick6703.dpdns.org/api/health", {
        headers: { Origin: "https://evil.example.com" },
      }),
      { APP_ORIGIN: "https://prismoar.simpnick6703.dpdns.org" },
    );
    expect(evilRes.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("answers OPTIONS preflight for allowed origins only", async () => {
    const okPreflight = await worker.fetch(
      new Request("https://prismoar.simpnick6703.dpdns.org/api/health", {
        method: "OPTIONS",
        headers: { Origin: "http://localhost:5173" },
      }),
      { APP_ORIGIN: "https://prismoar.simpnick6703.dpdns.org" },
    );
    expect(okPreflight.status).toBe(204);
    expect(okPreflight.headers.get("Access-Control-Allow-Origin")).toBe("http://localhost:5173");

    const badPreflight = await worker.fetch(
      new Request("https://prismoar.simpnick6703.dpdns.org/api/health", {
        method: "OPTIONS",
        headers: { Origin: "https://evil.example.com" },
      }),
      { APP_ORIGIN: "https://prismoar.simpnick6703.dpdns.org" },
    );
    expect(badPreflight.status).toBe(403);
    expect(badPreflight.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });
});
