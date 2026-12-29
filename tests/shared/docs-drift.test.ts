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

function collectTypeScriptFiles(dir: string): readonly string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTypeScriptFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function splitTopLevelCommas(line: string): readonly string[] {
  const parts: string[] = [];
  let current = "";
  let braceDepth = 0;
  for (const ch of line) {
    if (ch === "{") {
      braceDepth += 1;
      current += ch;
    } else if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      current += ch;
    } else if (ch === "," && braceDepth === 0) {
      const trimmed = current.trim();
      if (trimmed.length > 0) {
        parts.push(trimmed);
      }
      current = "";
    } else {
      current += ch;
    }
  }
  const tail = current.trim();
  if (tail.length > 0) {
    parts.push(tail);
  }
  return parts;
}

const TOP_LEVEL_DOC_FILES = readdirSync(DOCS_DIR)
  .filter((name) => name.endsWith(".md"))
  .sort();

const ALL_DOC_FILES = collectMarkdownFiles(DOCS_DIR);

const REPO_PATH_PREFIXES = /^(src|migrations|tools|public|tests|\.github)\//;
const PLACEHOLDER_OR_WILDCARD = /[<>*]/;

const DOCUMENTED_NON_WORKER_ENV_KEYS: ReadonlySet<string> = new Set([
  // Local Docker Postgres and Hyperdrive setup parameters
  "LOCAL_POSTGRES_DSN",
  "POSTGRES_DB_HOST",
  "POSTGRES_DB_PORT",
  "POSTGRES_DB_NAME",
  "POSTGRES_DB_USER",
  "POSTGRES_DB_PASSWORD",
  // GitHub Actions manual deploy secrets
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  // Documented D1-seeded / runtime configuration defaults
  "POSTGRES_SYNC_URL",
  "THREAD_TITLE_MODEL",
  "THREAD_TITLE_REASONING_EFFORT",
  "COMPACTION_REASONING_EFFORT",
  "COMPACTION_CONTEXT_RATIO",
  "COMPACTION_MAX_TOKENS",
  "WAL_SYNC_BATCH_SIZE",
  "D1_FLUSH_AFTER_DAYS",
  "HISTORY_RETENTION_DAYS",
  "BYOK_PERSIST_DAYS",
  "GIT_EXPORT_TTL_HOURS",
  "GIT_EXPORT_MAX_PER_DAY",
  "EXPORT_MAX_DIFF_LINES",
  "EXPORT_MAX_TOTAL_LINES",
]);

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

  it("rejects unshipped packages, WalSyncCoordinator, azure_foundry, stale cleanup claims, and removed routes in docs/*.md and .env.example", () => {
    const forbiddenPatterns: ReadonlyArray<{ readonly label: string; readonly regex: RegExp }> = [
      { label: "Tailwind v4", regex: /\bTailwind v4\b/i },
      { label: "isomorphic-git", regex: /\bisomorphic-git\b/i },
      { label: "react-markdown", regex: /\breact-markdown\b/i },
      { label: "rehype-sanitize", regex: /\brehype-sanitize\b/i },
      { label: "lucide-react", regex: /\blucide-react\b/i },
      { label: "WalSyncCoordinator", regex: /\bWalSyncCoordinator\b/ },
      { label: "azure_foundry", regex: /\bazure_foundry\b/ },
      { label: "WAL_SYNC_DEBOUNCE_SECONDS", regex: /\bWAL_SYNC_DEBOUNCE_SECONDS\b/ },
      { label: "Artifacts.delete()", regex: /\bArtifacts\.delete\s*\(/ },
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

  it("keeps .env.example synchronized with AppEnv string keys in src/worker/env.ts", () => {
    const envTs = readFileSync(resolve(ROOT, "src/worker/env.ts"), "utf8");
    const envExample = readFileSync(resolve(ROOT, ".env.example"), "utf8");

    const appEnvStringKeys = [...envTs.matchAll(/^\s*readonly\s+([A-Z][A-Z0-9_]*)\??:\s*string\s*;/gm)]
      .map((match) => match[1] ?? "")
      .filter((key) => key.length > 0);

    expect(appEnvStringKeys.length).toBeGreaterThan(0);

    const envExampleKeys = new Set<string>(
      [...envExample.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)]
        .map((match) => match[1] ?? "")
        .filter((key) => key.length > 0),
    );

    const missingInExample = appEnvStringKeys.filter((key) => !envExampleKeys.has(key));
    expect(
      missingInExample,
      `AppEnv string keys missing from .env.example:\n${missingInExample.join("\n")}`,
    ).toEqual([]);

    const appEnvKeySet = new Set<string>(appEnvStringKeys);
    const unexpectedInExample = [...envExampleKeys]
      .filter((key) => !appEnvKeySet.has(key) && !DOCUMENTED_NON_WORKER_ENV_KEYS.has(key))
      .sort();

    expect(
      unexpectedInExample,
      `Unexpected or removed keys in .env.example (not in AppEnv or documented allow-list):\n${unexpectedInExample.join("\n")}`,
    ).toEqual([]);
    expect(envExampleKeys.has("WAL_SYNC_DEBOUNCE_SECONDS")).toBe(false);
  });

  it("matches live Worker Hono routes against docs/ARCHITECTURE.md section 4.3", () => {
    const workerFiles = collectTypeScriptFiles(resolve(ROOT, "src/worker"));
    const liveRoutes = new Set<string>();

    for (const filePath of workerFiles) {
      const content = readFileSync(filePath, "utf8");
      const matches = [
        ...content.matchAll(/\bapp\.(get|post|put|patch|delete|all)\(\s*["']([^"']+)["']/g),
      ];
      for (const match of matches) {
        const rawMethod = (match[1] ?? "").toUpperCase();
        const routePath = match[2] ?? "";
        const normalizedMethod = rawMethod === "ALL" && routePath === "/api/health" ? "GET" : rawMethod;
        liveRoutes.add(`${normalizedMethod} ${routePath}`);
      }
    }

    expect(liveRoutes.size).toBeGreaterThan(0);

    const architecture = readFileSync(resolve(DOCS_DIR, "ARCHITECTURE.md"), "utf8");
    const sectionMatch = /### 4\.3[^\n]*\n([\s\S]*?)(?:\n---|\n## )/.exec(architecture);
    expect(sectionMatch, "docs/ARCHITECTURE.md must contain section 4.3").not.toBeNull();
    const sectionBody = sectionMatch?.[1] ?? "";

    const documentedRoutes = new Set<string>();
    const docMatches = [
      ...sectionBody.matchAll(
        /`((?:GET|POST|PUT|PATCH|DELETE|ALL)(?:\/(?:GET|POST|PUT|PATCH|DELETE|ALL))*)\s+(\/(?:api|auth)[^`\s?]*)[^`]*`/g,
      ),
    ];
    for (const match of docMatches) {
      const methods = (match[1] ?? "").split("/");
      const routePath = match[2] ?? "";
      for (const method of methods) {
        documentedRoutes.add(`${method} ${routePath}`);
      }
    }

    const omittedFromDocs = [...liveRoutes].filter((route) => !documentedRoutes.has(route)).sort();
    const unimplementedInDocs = [...documentedRoutes].filter((route) => !liveRoutes.has(route)).sort();

    expect(
      omittedFromDocs,
      `Live Worker routes omitted from docs/ARCHITECTURE.md section 4.3:\n${omittedFromDocs.join("\n")}`,
    ).toEqual([]);
    expect(
      unimplementedInDocs,
      `Unimplemented routes listed as active in docs/ARCHITECTURE.md section 4.3:\n${unimplementedInDocs.join("\n")}`,
    ).toEqual([]);
  });

  it("verifies all fenced file-tree entries in docs/IMPLEMENTATION_PLAN.md exist on disk", () => {
    const planDoc = readFileSync(resolve(DOCS_DIR, "IMPLEMENTATION_PLAN.md"), "utf8");
    const treeMatch = /## Planned File Structure[\s\S]*?```text\n([\s\S]*?)```/.exec(planDoc);
    expect(treeMatch, "docs/IMPLEMENTATION_PLAN.md must contain a fenced Planned File Structure tree").not.toBeNull();
    const treeBody = treeMatch?.[1] ?? "";

    const stack: Array<{ readonly indent: number; readonly prefix: string }> = [];
    const checkedPaths: string[] = [];
    const missing: string[] = [];

    for (const rawLine of treeBody.split("\n")) {
      const withoutComment = rawLine.replace(/\s+#.*$/, "");
      const trimmed = withoutComment.trim();
      if (trimmed.length === 0 || trimmed === "<repo-root>/") {
        continue;
      }

      const indent = withoutComment.length - withoutComment.trimStart().length;
      while (stack.length > 0 && (stack[stack.length - 1]?.indent ?? -1) >= indent) {
        stack.pop();
      }
      const parentPrefix = stack[stack.length - 1]?.prefix ?? "";

      const entries = splitTopLevelCommas(trimmed);
      if (entries.length === 1 && (entries[0] ?? "").endsWith("/") && !(entries[0] ?? "").includes("{")) {
        const dirEntry = entries[0] ?? "";
        const nextPrefix = `${parentPrefix}${dirEntry}`;
        stack.push({ indent, prefix: nextPrefix });
        const dirPath = nextPrefix.replace(/\/+$/, "");
        checkedPaths.push(dirPath);
        if (!existsSync(resolve(ROOT, dirPath))) {
          missing.push(dirPath);
        }
        continue;
      }

      for (const entry of entries) {
        for (const expanded of expandBraceGlobs(entry)) {
          const fullRel = `${parentPrefix}${expanded}`.replace(/\/+$/, "");
          if (fullRel.endsWith("/*")) {
            const wildcardDir = fullRel.slice(0, -2);
            checkedPaths.push(wildcardDir);
            if (!existsSync(resolve(ROOT, wildcardDir))) {
              missing.push(wildcardDir);
            }
            continue;
          }
          if (PLACEHOLDER_OR_WILDCARD.test(fullRel)) {
            continue;
          }
          checkedPaths.push(fullRel);
          if (!existsSync(resolve(ROOT, fullRel))) {
            missing.push(fullRel);
          }
        }
      }
    }

    expect(checkedPaths.length).toBeGreaterThan(20);
    expect(
      missing,
      `Nonexistent paths in docs/IMPLEMENTATION_PLAN.md Planned File Structure:\n${missing.join("\n")}`,
    ).toEqual([]);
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
