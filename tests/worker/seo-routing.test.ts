import { describe, expect, it } from "vitest";
import type { ApiEnvelope } from "../../src/shared/api-envelope.js";
import type { AppEnv } from "../../src/worker/env.js";
import worker, {
  normalizeTrailingSlashPath,
  VALID_SPA_ROUTES,
} from "../../src/worker/index.js";

function createMockAssetsFetcher(): {
  readonly fetcher: Fetcher;
  readonly fetchedUrls: string[];
} {
  const fetchedUrls: string[] = [];
  const fetcher = {
    async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const req = input instanceof Request ? input : new Request(input, init);
      fetchedUrls.push(req.url);
      return new Response(
        req.method === "HEAD" ? null : "<!doctype html><html><head><title>PrismOar</title></head><body>SPA</body></html>",
        {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        },
      );
    },
  } as unknown as Fetcher;

  return { fetcher, fetchedUrls };
}

describe("Worker SEO routing: trailing-slash 301 redirects, SPA routes, and true 404s", () => {
  it("normalizes non-root trailing-slash paths while ignoring root, /api/*, and /auth/*", () => {
    expect(normalizeTrailingSlashPath("/")).toBeNull();
    expect(normalizeTrailingSlashPath("/privacy")).toBeNull();
    expect(normalizeTrailingSlashPath("/api/")).toBeNull();
    expect(normalizeTrailingSlashPath("/api/health/")).toBeNull();
    expect(normalizeTrailingSlashPath("/auth/")).toBeNull();
    expect(normalizeTrailingSlashPath("/auth/discord/login/")).toBeNull();

    expect(normalizeTrailingSlashPath("/privacy/")).toBe("/privacy");
    expect(normalizeTrailingSlashPath("/terms///")).toBe("/terms");
    expect(normalizeTrailingSlashPath("/workspace/")).toBe("/workspace");
    expect(normalizeTrailingSlashPath("//evil.com/")).toBe("/evil.com");
    expect(normalizeTrailingSlashPath("///")).toBe("/");
  });

  it("returns 301 permanent redirect for non-root trailing-slash paths and preserves query strings", async () => {
    const res = await worker.fetch(
      new Request("https://prismoar.simpnick6703.dpdns.org/privacy/?utm_source=launch&ref=1"),
    );

    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe("/privacy?utm_source=launch&ref=1");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("X-Request-Id")).toBeTruthy();

    const headRes = await worker.fetch(
      new Request("https://prismoar.simpnick6703.dpdns.org/terms/?a=b", { method: "HEAD" }),
    );
    expect(headRes.status).toBe(301);
    expect(headRes.headers.get("Location")).toBe("/terms?a=b");
    expect(await headRes.text()).toBe("");
  });

  it("prevents protocol-relative open redirects on leading double-slash trailing-slash paths", async () => {
    const res = await worker.fetch(
      new Request("https://prismoar.simpnick6703.dpdns.org//evil.example/?x=1"),
    );

    expect(res.status).toBe(301);
    const location = res.headers.get("Location") ?? "";
    expect(location).toBe("/evil.example?x=1");
    expect(location.startsWith("//")).toBe(false);
  });

  it("leaves / and /api/* and /auth/* untouched by trailing-slash redirects", async () => {
    const { fetcher } = createMockAssetsFetcher();
    const env: AppEnv = { ASSETS: fetcher };

    const rootRes = await worker.fetch(
      new Request("https://prismoar.simpnick6703.dpdns.org/"),
      env,
    );
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("Location")).toBeNull();

    const apiRes = await worker.fetch(
      new Request("https://prismoar.simpnick6703.dpdns.org/api/health/"),
      env,
    );
    expect(apiRes.status).toBe(404);
    expect(apiRes.headers.get("Location")).toBeNull();
    const apiBody = (await apiRes.json()) as ApiEnvelope<null>;
    expect(apiBody.responseCode).toBe("NOT_FOUND");

    const authRes = await worker.fetch(
      new Request("https://prismoar.simpnick6703.dpdns.org/auth/unknown/"),
      env,
    );
    expect(authRes.status).toBe(404);
    expect(authRes.headers.get("Location")).toBeNull();
  });

  it("serves all valid SPA routes with 200 OK from ASSETS and applies security headers", async () => {
    const expectedRoutes = [
      "/",
      "/workspace",
      "/diff",
      "/settings",
      "/admin",
      "/privacy",
      "/terms",
    ] as const;

    expect([...VALID_SPA_ROUTES]).toEqual([...expectedRoutes]);

    for (const route of expectedRoutes) {
      const { fetcher, fetchedUrls } = createMockAssetsFetcher();
      const env: AppEnv = { ASSETS: fetcher };

      const res = await worker.fetch(
        new Request(`https://prismoar.simpnick6703.dpdns.org${route}`),
        env,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/html");
      expect(res.headers.get("X-Frame-Options")).toBe("DENY");
      expect(res.headers.get("Content-Security-Policy")).toContain("script-src 'self'");
      expect(await res.text()).toContain("PrismOar");
      expect(fetchedUrls).toEqual(["https://prismoar.simpnick6703.dpdns.org/"]);

      const headRes = await worker.fetch(
        new Request(`https://prismoar.simpnick6703.dpdns.org${route}`, { method: "HEAD" }),
        env,
      );
      expect(headRes.status).toBe(200);
      expect(await headRes.text()).toBe("");
    }
  });

  it("returns true HTTP 404 for unknown non-asset paths instead of serving index.html", async () => {
    const { fetcher, fetchedUrls } = createMockAssetsFetcher();
    const env: AppEnv = { ASSETS: fetcher };

    for (const unknownPath of ["/does-not-exist", "/privacy/extra", "/foo/bar"]) {
      const res = await worker.fetch(
        new Request(`https://prismoar.simpnick6703.dpdns.org${unknownPath}`),
        env,
      );
      expect(res.status).toBe(404);
      expect(res.headers.get("Content-Type")).toContain("text/html");
      expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
      expect(res.headers.get("X-Frame-Options")).toBe("DENY");
      expect(res.headers.get("Content-Security-Policy")).toContain("script-src 'self'");
      const body = await res.text();
      expect(body).toContain("404");
      expect(body).not.toMatch(/<script\b/i);
      expect(body).not.toMatch(/<style\b/i);

      const headRes = await worker.fetch(
        new Request(`https://prismoar.simpnick6703.dpdns.org${unknownPath}`, { method: "HEAD" }),
        env,
      );
      expect(headRes.status).toBe(404);
      expect(await headRes.text()).toBe("");
    }

    expect(fetchedUrls).toEqual([]);
  });
});
