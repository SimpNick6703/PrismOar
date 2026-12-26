import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

interface PackageJson {
  readonly scripts?: Record<string, string>;
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
}

interface WranglerConfig {
  readonly routes?: ReadonlyArray<{ readonly pattern?: string }>;
  readonly durable_objects?: { readonly bindings?: ReadonlyArray<unknown> };
}

function stripJsoncComments(raw: string): string {
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

describe("README.md doc-drift checks", () => {
  const readme = readFileSync(resolve(ROOT, "README.md"), "utf8");
  const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8")) as PackageJson;
  const wrangler = JSON.parse(
    stripJsoncComments(readFileSync(resolve(ROOT, "wrangler.jsonc"), "utf8")),
  ) as WranglerConfig;

  it("only documents npm run scripts that exist in package.json", () => {
    const scripts = pkg.scripts ?? {};
    const matches = [...readme.matchAll(/\bnpm run ([A-Za-z0-9:_-]+)/g)];
    expect(matches.length).toBeGreaterThan(0);

    for (const match of matches) {
      const scriptName = match[1]!;
      expect(
        Object.prototype.hasOwnProperty.call(scripts, scriptName),
        `README.md references "npm run ${scriptName}" which is missing from package.json scripts`,
      ).toBe(true);
    }
  });

  it("includes the production custom domain from wrangler.jsonc", () => {
    const prodPattern = wrangler.routes?.[0]?.pattern;
    expect(prodPattern).toBeTruthy();
    expect(readme).toContain(prodPattern!);
  });

  it("resolves all relative markdown file links on disk", () => {
    const linkMatches = [...readme.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)];
    expect(linkMatches.length).toBeGreaterThan(0);

    for (const match of linkMatches) {
      const target = match[1]!.trim();
      if (
        target.startsWith("http://") ||
        target.startsWith("https://") ||
        target.startsWith("/") ||
        target.startsWith("#") ||
        target.startsWith("mailto:")
      ) {
        continue;
      }
      const cleanTarget = target.split("#")[0] ?? target;
      const fullPath = resolve(ROOT, cleanTarget);
      expect(
        existsSync(fullPath),
        `README.md relative link "${target}" does not exist on disk at ${fullPath}`,
      ).toBe(true);
    }
  });

  it("does not reintroduce stale pre-implementation claims or unshipped stack items", () => {
    expect(readme).not.toMatch(/Early setup and architecture phase/i);
    expect(readme).not.toMatch(/Discord and GitHub planned/i);

    const stackSectionMatch = /## Current Stack([\s\S]*?)(?:\n## |$)/.exec(readme);
    expect(stackSectionMatch).not.toBeNull();
    const stackSection = stackSectionMatch?.[1] ?? "";

    const allDeps = new Set<string>([
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.devDependencies ?? {}),
    ]);
    const hasDurableObjects = (wrangler.durable_objects?.bindings?.length ?? 0) > 0;

    if (!allDeps.has("tailwindcss")) {
      expect(stackSection).not.toMatch(/Tailwind CSS/i);
    }
    if (!allDeps.has("isomorphic-git")) {
      expect(stackSection).not.toMatch(/isomorphic-git/i);
    }
    if (!hasDurableObjects) {
      expect(stackSection).not.toMatch(/Durable Objects/i);
    }
  });
});
