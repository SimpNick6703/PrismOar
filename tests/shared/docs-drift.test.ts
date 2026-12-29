import { existsSync, readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const DOCS_DIR = resolve(ROOT, "docs");

function collectMarkdownFiles(dir: string): readonly string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectMarkdownFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      results.push(relative(DOCS_DIR, fullPath).replaceAll("\\", "/"));
    }
  }
  return results.sort();
}

function expandBraceGlobs(pattern: string): readonly string[] {
  const match = /\{([^{}]+)\}/.exec(pattern);
  if (match === null || match.index === undefined) {
    return [pattern];
  }
  const prefix = pattern.slice(0, match.index);
  const suffix = pattern.slice(match.index + match[0].length);
  const options = (match[1] ?? "").split(",");
  const expanded: string[] = [];
  for (const option of options) {
    expanded.push(...expandBraceGlobs(`${prefix}${option.trim()}${suffix}`));
  }
  return expanded;
}

const TOP_LEVEL_DOC_FILES = readdirSync(DOCS_DIR)
  .filter((name) => name.endsWith(".md"))
  .sort();

const ALL_DOC_FILES = collectMarkdownFiles(DOCS_DIR);

const REPO_PATH_PREFIXES = /^(src|migrations|tools|public|tests|\.github)\//;
const PLACEHOLDER_OR_WILDCARD = /[<>*]/;

describe("companion docs drift checks", () => {
  it("verifies all backticked repository file paths in docs/**/*.md exist on disk", () => {
    const missing: string[] = [];

    for (const relPath of ALL_DOC_FILES) {
      const content = readFileSync(resolve(DOCS_DIR, relPath), "utf8");
      const matches = [...content.matchAll(/`([^`\n]+)`/g)];
      for (const match of matches) {
        const candidate = (match[1] ?? "").trim();
        if (!REPO_PATH_PREFIXES.test(candidate) || PLACEHOLDER_OR_WILDCARD.test(candidate)) {
          continue;
        }
        for (const expandedPath of expandBraceGlobs(candidate)) {
          if (PLACEHOLDER_OR_WILDCARD.test(expandedPath)) {
            continue;
          }
          const fullPath = resolve(ROOT, expandedPath);
          if (!existsSync(fullPath)) {
            missing.push(`docs/${relPath}: ${expandedPath}`);
          }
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
      { label: "POST /api/threads/:id/tts", regex: /POST \/api\/threads\/:id\/tts\b/ },
    ];

    const targets: readonly { readonly name: string; readonly content: string }[] = [
      ...TOP_LEVEL_DOC_FILES.map((fileName) => ({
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

  it("keeps repo-root AGENTS.md and docs/DESIGN.md synchronized on Design Guidelines and Visual Verification", () => {
    const agentsPath = resolve(ROOT, "AGENTS.md");
    expect(existsSync(agentsPath), "repo-root AGENTS.md must exist").toBe(true);

    const agentsContent = readFileSync(agentsPath, "utf8");
    const designContent = readFileSync(resolve(DOCS_DIR, "DESIGN.md"), "utf8");

    const startMarker = "### Corner Radius and Shapes";
    const endMarker =
      "Fix any defects found and re-capture to confirm before finishing.";

    const extractGuidelinesBlock = (content: string, label: string): string => {
      const startIndex = content.indexOf(startMarker);
      expect(startIndex, `${label} must include "${startMarker}"`).toBeGreaterThanOrEqual(0);
      const endIndex = content.indexOf(endMarker, startIndex);
      expect(endIndex, `${label} must include "${endMarker}"`).toBeGreaterThan(startIndex);
      return content.slice(startIndex, endIndex + endMarker.length).trim();
    };

    const agentsBlock = extractGuidelinesBlock(agentsContent, "AGENTS.md");
    const designBlock = extractGuidelinesBlock(designContent, "docs/DESIGN.md");

    expect(designBlock).toBe(agentsBlock);
    expect(agentsBlock).toContain("### Mandatory Visual Verification Before Delivery");
    for (let index = 1; index <= 25; index += 1) {
      expect(agentsBlock, `Guideline ${index} must be present`).toMatch(
        new RegExp(`^${index}\\. `, "m"),
      );
    }
  });
});
