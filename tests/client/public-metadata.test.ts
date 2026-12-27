import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

describe("public metadata, crawler rules, and legal disclosures", () => {
  it("index.html includes description and Open Graph metadata", () => {
    const html = readFileSync(resolve(ROOT, "index.html"), "utf8");
    expect(html).toMatch(/<meta\s+name="description"\s+content="[^"]+"/i);
    expect(html).toMatch(/<meta\s+property="og:title"\s+content="PrismOar"/i);
    expect(html).toMatch(/<meta\s+property="og:description"\s+content="[^"]+"/i);
    expect(html).toMatch(/<meta\s+property="og:type"\s+content="website"/i);
    expect(html).toMatch(
      /<meta\s+property="og:url"\s+content="https:\/\/prismoar\.simpnick6703\.dpdns\.org"/i,
    );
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

  it("public/robots.txt allows / and disallows api, auth, settings, and admin routes", () => {
    const robots = readFileSync(resolve(ROOT, "public/robots.txt"), "utf8");
    expect(robots).toContain("Allow: /");
    expect(robots).toContain("Disallow: /api/");
    expect(robots).toContain("Disallow: /auth/");
    expect(robots).toContain("Disallow: /settings");
    expect(robots).toContain("Disallow: /admin");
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
