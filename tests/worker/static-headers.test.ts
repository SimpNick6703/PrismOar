import { describe, expect, it } from "vitest";
import indexHtmlRaw from "../../index.html?raw";
import publicHeadersRaw from "../../public/_headers?raw";
import {
  applySecurityHeaders,
  buildCspHeader,
  STRICT_TRANSPORT_SECURITY_HEADER,
} from "../../src/worker/http-utils.js";

const clientTsxSources = import.meta.glob<string>("../../src/client/**/*.tsx", {
  query: "?raw",
  import: "default",
  eager: true,
});

function parseCloudflareHeaders(content: string): Map<string, Map<string, string>> {
  const sections = new Map<string, Map<string, string>>();
  let currentPath: string | null = null;

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }
    if (!rawLine.startsWith(" ") && !rawLine.startsWith("\t")) {
      currentPath = trimmed;
      if (!sections.has(currentPath)) {
        sections.set(currentPath, new Map<string, string>());
      }
      continue;
    }
    if (currentPath !== null) {
      const colonIdx = trimmed.indexOf(":");
      if (colonIdx > 0) {
        const name = trimmed.slice(0, colonIdx).trim();
        const value = trimmed.slice(colonIdx + 1).trim();
        sections.get(currentPath)?.set(name, value);
      }
    }
  }

  return sections;
}

describe("static _headers parity, Worker HSTS, and strict CSP compliance", () => {
  it("defines a global /* security header block in public/_headers matching Worker CSP and HSTS", () => {
    const sections = parseCloudflareHeaders(publicHeadersRaw);

    const globalHeaders = sections.get("/*");
    expect(globalHeaders).toBeDefined();

    const csp = globalHeaders?.get("Content-Security-Policy");
    expect(csp).toBe(buildCspHeader());
    expect(csp).toContain("style-src 'self'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");

    expect(globalHeaders?.get("X-Frame-Options")).toBe("DENY");
    expect(globalHeaders?.get("X-Content-Type-Options")).toBe("nosniff");
    expect(globalHeaders?.get("Referrer-Policy")).toBe("no-referrer");
    expect(globalHeaders?.get("Permissions-Policy")).toBe(
      "camera=(), microphone=(), geolocation=()",
    );
    expect(globalHeaders?.get("Strict-Transport-Security")).toBe(
      STRICT_TRANSPORT_SECURITY_HEADER,
    );
    expect(globalHeaders?.get("Strict-Transport-Security")).not.toContain("preload");
    expect(globalHeaders?.has("Cache-Control")).toBe(false);
  });

  it("preserves UTF-8 Markdown Content-Type rule for /llms.md in public/_headers", () => {
    const sections = parseCloudflareHeaders(publicHeadersRaw);

    const llmsHeaders = sections.get("/llms.md");
    expect(llmsHeaders?.get("Content-Type")).toBe("text/markdown; charset=utf-8");
  });

  it("applies Strict-Transport-Security without preload in applySecurityHeaders", () => {
    const headers = new Headers();
    applySecurityHeaders(headers, "req-test-123");

    expect(headers.get("Strict-Transport-Security")).toBe(
      STRICT_TRANSPORT_SECURITY_HEADER,
    );
    expect(headers.get("Strict-Transport-Security")).not.toContain("preload");
    expect(headers.get("Content-Security-Policy")).toBe(buildCspHeader());
  });

  it("contains zero inline style attributes or style tags in client TSX and index.html", () => {
    const entries: ReadonlyArray<readonly [string, string]> = [
      ...Object.entries(clientTsxSources),
      ["index.html", indexHtmlRaw],
    ];
    expect(entries.length).toBeGreaterThan(1);

    const violations: string[] = [];
    for (const [filePath, source] of entries) {
      if (/\bstyle\s*=\s*\{/.test(source) || /\bstyle\s*=\s*["']/.test(source)) {
        violations.push(filePath);
      }
      if (/<style\b/i.test(source)) {
        violations.push(filePath);
      }
    }

    expect(violations).toEqual([]);
  });
});
