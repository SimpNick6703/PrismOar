import { describe, expect, it } from "vitest";
import wranglerRaw from "../../wrangler.jsonc?raw";
import headersRaw from "../../public/_headers?raw";

interface WranglerConfig {
  readonly minify?: boolean;
  readonly keep_names?: boolean;
  readonly workers_dev?: boolean;
  readonly preview_urls?: boolean;
  readonly assets?: {
    readonly directory?: string;
    readonly binding?: string;
    readonly not_found_handling?: string;
    readonly run_worker_first?: readonly string[];
  };
}

describe("wrangler.jsonc and public/_headers configuration", () => {
  it("enables minification, disables keep_names, configures SPA fallback, omits unused ASSETS binding, and keeps API/auth worker-first", () => {
    const parsed = JSON.parse(wranglerRaw) as WranglerConfig;

    expect(parsed.minify).toBe(true);
    expect(parsed.keep_names).toBe(false);
    expect(parsed.workers_dev).toBe(false);
    expect(parsed.preview_urls).toBe(false);
    expect(parsed.assets?.directory).toBe("dist/client");
    expect(parsed.assets?.binding).toBeUndefined();
    expect(parsed.assets?.not_found_handling).toBe("single-page-application");
    expect(parsed.assets?.run_worker_first).toEqual(["/api/*", "/auth/*"]);
  });

  it("configures static security headers, immutable /assets/* cache, and UTF-8 /llms.md in public/_headers", () => {
    expect(headersRaw).toContain("X-Content-Type-Options: nosniff");
    expect(headersRaw).toContain("X-Frame-Options: DENY");
    expect(headersRaw).toContain("Referrer-Policy: no-referrer");
    expect(headersRaw).toContain("Permissions-Policy: camera=(), microphone=(), geolocation=()");
    expect(headersRaw).toContain("Content-Security-Policy: default-src 'self'");
    expect(headersRaw).toContain("/assets/*");
    expect(headersRaw).toContain("Cache-Control: public, max-age=31536000, immutable");
    expect(headersRaw).toContain("/llms.md");
    expect(headersRaw).toContain("Content-Type: text/markdown; charset=utf-8");
  });
});
