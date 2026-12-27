import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const DOCS_DIR = resolve(ROOT, "docs");

const DOC_FILES = readdirSync(DOCS_DIR)
  .filter((name) => name.endsWith(".md"))
  .sort();

const REPO_PATH_PREFIXES = /^(src|migrations|tools|public|tests|\.github)\//;
const PLACEHOLDER_OR_GLOB = /[<>*{}]/;

describe("companion docs drift checks", () => {
  it("verifies all backticked repository file paths in docs/*.md exist on disk", () => {
    const missing: string[] = [];

    for (const fileName of DOC_FILES) {
      const content = readFileSync(resolve(DOCS_DIR, fileName), "utf8");
      const matches = [...content.matchAll(/`([^`\n]+)`/g)];
      for (const match of matches) {
        const candidate = (match[1] ?? "").trim();
        if (!REPO_PATH_PREFIXES.test(candidate) || PLACEHOLDER_OR_GLOB.test(candidate)) {
          continue;
        }
        const fullPath = resolve(ROOT, candidate);
        if (!existsSync(fullPath)) {
          missing.push(`docs/${fileName}: ${candidate}`);
        }
      }
    }

    expect(missing, `Missing backticked repo paths:\n${missing.join("\n")}`).toEqual([]);
  });

  it("rejects unshipped packages, WalSyncCoordinator, azure_foundry, and removed routes in docs/*.md and .env.example", () => {
    const forbiddenPatterns: ReadonlyArray<{ readonly label: string; readonly regex: RegExp }> = [
      { label: "Tailwind v4", regex: /\bTailwind v4\b/i },
      { label: "isomorphic-git", regex: /\bisomorphic-git\b/i },
      { label: "react-markdown", regex: /\breact-markdown\b/i },
      { label: "rehype-sanitize", regex: /\brehype-sanitize\b/i },
      { label: "lucide-react", regex: /\blucide-react\b/i },
      { label: "WalSyncCoordinator", regex: /\bWalSyncCoordinator\b/ },
      { label: "azure_foundry", regex: /\bazure_foundry\b/ },
      { label: "/api/sarvam/models", regex: /\/api\/sarvam\/models\b/ },
      { label: "PATCH /api/settings/preferences", regex: /PATCH \/api\/settings\/preferences\b/ },
      { label: "PATCH /api/admin/settings (without /:key)", regex: /PATCH \/api\/admin\/settings(?!\/:key)\b/ },
    ];

    const targets: readonly { readonly name: string; readonly content: string }[] = [
      ...DOC_FILES.map((fileName) => ({
        name: `docs/${fileName}`,
        content: readFileSync(resolve(DOCS_DIR, fileName), "utf8"),
      })),
      {
        name: ".env.example",
        content: readFileSync(resolve(ROOT, ".env.example"), "utf8"),
      },
    ];

    const violations: string[] = [];
    for (const target of targets) {
      for (const { label, regex } of forbiddenPatterns) {
        if (regex.test(target.content)) {
          violations.push(`${target.name} contains forbidden stale reference: ${label}`);
        }
      }
    }

    expect(violations, violations.join("\n")).toEqual([]);
  });

  it("documents both main and staging pull_request CI branches in docs", () => {
    const ci = readFileSync(resolve(ROOT, ".github/workflows/ci.yml"), "utf8");
    expect(ci).toContain("- main");
    expect(ci).toContain("- staging");

    for (const fileName of ["README.md", "FEATURES.md", "IMPLEMENTATION_PLAN.md"]) {
      const content = readFileSync(resolve(DOCS_DIR, fileName), "utf8");
      expect(content, `docs/${fileName} should mention both main and staging CI triggers`).toMatch(
        /`main`\s+and\s+`staging`/,
      );
    }
  });
});
