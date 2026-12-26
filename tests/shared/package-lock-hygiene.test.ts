import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

interface RootPackageJson {
  readonly name: string;
  readonly version: string;
  readonly license: string;
}

interface PackageLockJson {
  readonly name: string;
  readonly version: string;
  readonly packages?: {
    readonly ""?: {
      readonly name?: string;
      readonly version?: string;
      readonly license?: string;
    };
  };
}

describe("package-lock.json metadata hygiene", () => {
  it("matches root name, version, and license with package.json", () => {
    const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8")) as RootPackageJson;
    const lock = JSON.parse(
      readFileSync(resolve(ROOT, "package-lock.json"), "utf8"),
    ) as PackageLockJson;

    expect(lock.name).toBe(pkg.name);
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages?.[""]?.name).toBe(pkg.name);
    expect(lock.packages?.[""]?.version).toBe(pkg.version);
    expect(lock.packages?.[""]?.license).toBe(pkg.license);

    expect(lock.name).not.toBe("sarvamai-hackathon");
    expect(lock.packages?.[""]?.name).not.toBe("sarvamai-hackathon");
  });
});
