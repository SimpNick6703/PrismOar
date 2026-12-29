import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

describe("public metadata, crawler rules, and legal disclosures", () => {
  it("index.html includes description, canonical, Open Graph, Twitter, and CSP-safe JSON-LD metadata", () => {
    const html = readFileSync(resolve(ROOT, "index.html"), "utf8");
    expect(html).toMatch(/<title>[^<]*PrismOar[^<]*<\/title>/i);
    expect(html).toMatch(/<meta\s+name="description"\s+content="[^"]+"/i);
    expect(html).toMatch(/<meta\s+name="robots"\s+content="index,\s*follow"/i);
    expect(html).toMatch(
      /<link\s+rel="canonical"\s+href="https:\/\/prismoar\.simpnick6703\.dpdns\.org\/"/i,
    );
    expect(html).toMatch(/<meta\s+property="og:site_name"\s+content="PrismOar"/i);
    expect(html).toMatch(/<meta\s+property="og:title"\s+content="PrismOar"/i);
    expect(html).toMatch(/<meta\s+property="og:description"\s+content="[^"]+"/i);
    expect(html).toMatch(/<meta\s+property="og:type"\s+content="website"/i);
    expect(html).toMatch(
      /<meta\s+property="og:url"\s+content="https:\/\/prismoar\.simpnick6703\.dpdns\.org"/i,
    );
    expect(html).toMatch(
      /<meta\s+property="og:image"\s+content="https:\/\/prismoar\.simpnick6703\.dpdns\.org\/og-preview\.jpg"/i,
    );
    expect(html).toMatch(/<meta\s+property="og:image:type"\s+content="image\/jpeg"/i);
    expect(html).toMatch(/<meta\s+property="og:image:width"\s+content="1200"/i);
    expect(html).toMatch(/<meta\s+property="og:image:height"\s+content="630"/i);
    expect(html).toMatch(/<meta\s+property="og:image:alt"\s+content="[^"]+"/i);
    expect(html).toMatch(
      /<meta\s+property="og:video"\s+content="https:\/\/prismoar\.simpnick6703\.dpdns\.org\/demo\/prismoar-demo\.mp4"/i,
    );
    expect(html).toMatch(
      /<meta\s+property="og:video:secure_url"\s+content="https:\/\/prismoar\.simpnick6703\.dpdns\.org\/demo\/prismoar-demo\.mp4"/i,
    );
    expect(html).toMatch(/<meta\s+property="og:video:type"\s+content="video\/mp4"/i);
    expect(html).toMatch(/<meta\s+property="og:video:width"\s+content="1920"/i);
    expect(html).toMatch(/<meta\s+property="og:video:height"\s+content="1080"/i);
    expect(html).toMatch(/<meta\s+name="twitter:card"\s+content="summary_large_image"/i);
    expect(html).toMatch(/<meta\s+name="twitter:title"\s+content="PrismOar"/i);
    expect(html).toMatch(/<meta\s+name="twitter:description"\s+content="[^"]+"/i);
    expect(html).toMatch(
      /<meta\s+name="twitter:image"\s+content="https:\/\/prismoar\.simpnick6703\.dpdns\.org\/og-preview\.jpg"/i,
    );
    expect(html).toMatch(/<meta\s+name="twitter:image:alt"\s+content="[^"]+"/i);

    // Strict CSP compliance: every <script> tag must either load an external src or be non-executable JSON-LD.
    const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scriptTags.length).toBeGreaterThanOrEqual(2);
    const jsonLdBlocks: string[] = [];
    for (const [, attrs = "", body = ""] of scriptTags) {
      const hasSrc = /\bsrc\s*=\s*["'][^"']+["']/i.test(attrs);
      const isJsonLd = /\btype\s*=\s*["']application\/ld\+json["']/i.test(attrs);
      expect(hasSrc || isJsonLd).toBe(true);
      if (hasSrc) {
        expect(body.trim()).toBe("");
      } else {
        jsonLdBlocks.push(body.trim());
      }
    }

    expect(jsonLdBlocks).toHaveLength(1);
    const parsedJsonLd = JSON.parse(jsonLdBlocks[0] ?? "") as {
      readonly "@context"?: string;
      readonly "@graph"?: ReadonlyArray<{
        readonly "@type"?: string;
        readonly name?: string;
        readonly url?: string;
      }>;
    };
    expect(parsedJsonLd["@context"]).toBe("https://schema.org");
    const graph = parsedJsonLd["@graph"] ?? [];
    const website = graph.find((entry) => entry["@type"] === "WebSite");
    const softwareApp = graph.find((entry) => entry["@type"] === "SoftwareApplication");
    expect(website).toBeDefined();
    expect(website?.name).toBe("PrismOar");
    expect(website?.url).toBe("https://prismoar.simpnick6703.dpdns.org/");
    expect(softwareApp).toBeDefined();
    expect(softwareApp?.name).toBe("PrismOar");
    expect(softwareApp?.url).toBe("https://prismoar.simpnick6703.dpdns.org/");

    const posterPath = resolve(ROOT, "public/og-preview.jpg");
    const videoPath = resolve(ROOT, "public/demo/prismoar-demo.mp4");
    expect(existsSync(posterPath)).toBe(true);
    expect(existsSync(videoPath)).toBe(true);
    // Cloudflare Workers Static Assets enforces a 25 MiB per-file ceiling.
    expect(statSync(videoPath).size).toBeLessThan(25 * 1024 * 1024);
  });

  it("public/sitemap.xml lists public indexable routes with clean canonical URLs", () => {
    const sitemap = readFileSync(resolve(ROOT, "public/sitemap.xml"), "utf8");
    expect(sitemap).toMatch(/^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    expect(sitemap).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
    expect(sitemap).toContain("</urlset>");

    const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1] ?? "");
    expect(locs).toEqual([
      "https://prismoar.simpnick6703.dpdns.org/",
      "https://prismoar.simpnick6703.dpdns.org/privacy",
      "https://prismoar.simpnick6703.dpdns.org/terms",
    ]);

    for (const loc of locs) {
      const parsed = new URL(loc);
      expect(parsed.origin).toBe("https://prismoar.simpnick6703.dpdns.org");
      if (parsed.pathname !== "/") {
        expect(parsed.pathname.endsWith("/")).toBe(false);
      }
    }
  });

  it("public/llms.md lists public routes, canonical URLs, and every starter bundle on disk", () => {
    const llms = readFileSync(resolve(ROOT, "public/llms.md"), "utf8");
    expect(llms).toContain("https://prismoar.simpnick6703.dpdns.org");
    expect(llms).toContain("https://github.com/SimpNick6703/PrismOar");
    expect(llms).toContain("`/`");
    expect(llms).toContain("`/workspace`");
    expect(llms).toContain("`/diff`");
    expect(llms).toContain("`/privacy`");
    expect(llms).toContain("`/terms`");

    const starterFiles = readdirSync(resolve(ROOT, "public/starters"))
      .filter((name) => name.endsWith(".json"))
      .sort();
    expect(starterFiles.length).toBeGreaterThanOrEqual(3);

    for (const fileName of starterFiles) {
      const routePath = `/starters/${fileName}`;
      expect(llms).toContain(routePath);
      expect(existsSync(resolve(ROOT, "public/starters", fileName))).toBe(true);
    }
  });

  it("public/robots.txt allows /, disallows private/app/API routes, and declares sitemap.xml", () => {
    const robots = readFileSync(resolve(ROOT, "public/robots.txt"), "utf8");
    expect(robots).toContain("User-agent: *");
    expect(robots).toContain("Allow: /");
    expect(robots).toContain("Disallow: /api/");
    expect(robots).toContain("Disallow: /auth/");
    expect(robots).toContain("Disallow: /admin");
    expect(robots).toContain("Disallow: /settings");
    expect(robots).toContain("Disallow: /workspace");
    expect(robots).toContain("Disallow: /diff");
    expect(robots).toContain("Sitemap: https://prismoar.simpnick6703.dpdns.org/sitemap.xml");
  });

  it("LegalPages.tsx discloses retention modes, Document AI, Bulbul TTS, Artifacts, and scoped binary rules", () => {
    const legal = readFileSync(resolve(ROOT, "src/client/components/LegalPages.tsx"), "utf8");
    expect(legal).toMatch(/Effective\s+\d{4}-\d{2}-\d{2}/);
    expect(legal).toContain("https://github.com/SimpNick6703/PrismOar");
    expect(legal).toMatch(/WAL archive sync/i);
    expect(legal).toMatch(/hidden from active views/i);
    expect(legal).toMatch(/disabled by default[\s\S]*bounded hourly/i);
    expect(legal).toMatch(/WAL archive sync is enabled[\s\S]*waits until WAL archive[\s\S]*sync completes/i);
    expect(legal).toMatch(/Sarvam[\s\S]*Document AI/i);
    expect(legal).toMatch(/Azure[\s\S]*Document Intelligence/i);
    expect(legal).toMatch(/PDF,\s*PNG,\s*and\s*JPEG/i);
    expect(legal).toMatch(/20 MB/i);
    expect(legal).toMatch(/10 MB/i);
    expect(legal).toMatch(/Azure BYOK[\s\S]*sessionStorage/i);
    expect(legal).toMatch(/Bulbul TTS/i);
    expect(legal).toContain("POST /api/tts");
    expect(legal).toMatch(/2,000 characters/i);
    expect(legal).toContain("prismoar.ttsPrefs");
    expect(legal).toMatch(/Cloudflare Artifacts/i);
    expect(legal).toMatch(/24-hour[\s\S]*read-only clone tokens/i);
    expect(legal).toMatch(/exported_repos/i);
    expect(legal).toMatch(/Unsupported binary uploads/i);
    expect(legal).toMatch(/disallowed in exported Git bundles/i);
  });
});
