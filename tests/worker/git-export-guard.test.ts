import { describe, expect, it } from "vitest";
import {
  canExportGit,
  computeCanonicalExportHash,
  validateExportFiles,
} from "../../src/worker/git-export-guard.js";

describe("git-export-guard", () => {
  it("accepts allow-listed documentation files and rejects code extensions", () => {
    const ok = validateExportFiles([
      { path: "notes/summary.md", content: "# Summary\nAll good." },
      { path: "graph.json", content: "{}" },
    ]);
    expect(ok.ok).toBe(true);

    const badExt = validateExportFiles([
      { path: "script.py", content: "print('hi')" },
    ]);
    expect(badExt.ok).toBe(false);
    expect(badExt.responseCode).toBe("DISALLOWED_FILE_TYPE");

    const traversal = validateExportFiles([
      { path: "../secret.md", content: "no" },
    ]);
    expect(traversal.ok).toBe(false);
    expect(traversal.responseCode).toBe("INVALID_EXPORT_PATH");
  });

  it("enforces per-file line and byte caps", () => {
    const tooManyLines = new Array<string>(501).fill("line").join("\n");
    const res = validateExportFiles([{ path: "big.log", content: tooManyLines }]);
    expect(res.ok).toBe(false);
    expect(res.responseCode).toBe("EXPORT_SIZE_LIMIT_EXCEEDED");
  });

  it("rejects .git segments, null bytes, control characters, dot segments, drive prefixes, untrimmed paths, dotfiles, and duplicates", () => {
    const invalidPaths: readonly string[] = [
      ".git/info/exclude.txt",
      ".GIT/hooks/post-checkout.txt",
      "sub/.git/config.md",
      "notes/a\u0000.md",
      "notes/a\n.md",
      "notes/a\t.md",
      "./notes/a.md",
      "docs/./marker.md",
      "C:/notes/a.md",
      "c:/notes/a.md",
      " notes/valid.md ",
      "docs/note.md ",
      "notes/file with space.md",
      "notes/bad;name.md",
    ];

    for (const badPath of invalidPaths) {
      const res = validateExportFiles([{ path: badPath, content: "ok" }]);
      expect(res.ok, `expected invalid path: ${JSON.stringify(badPath)}`).toBe(false);
      expect(res.responseCode, `expected INVALID_EXPORT_PATH for ${JSON.stringify(badPath)}`).toBe(
        "INVALID_EXPORT_PATH",
      );
    }

    const dotfileOnly = validateExportFiles([{ path: ".md", content: "ok" }]);
    expect(dotfileOnly.ok).toBe(false);
    expect(dotfileOnly.responseCode).toBe("DISALLOWED_FILE_TYPE");

    const nestedDotfile = validateExportFiles([{ path: "notes/.md", content: "ok" }]);
    expect(nestedDotfile.ok).toBe(false);
    expect(nestedDotfile.responseCode).toBe("DISALLOWED_FILE_TYPE");

    const binaryContent = validateExportFiles([{ path: "notes/a.md", content: "hello\u0000world" }]);
    expect(binaryContent.ok).toBe(false);
    expect(binaryContent.responseCode).toBe("DISALLOWED_FILE_TYPE");

    const duplicatePaths = validateExportFiles([
      { path: "notes/a.md", content: "one" },
      { path: "notes/a.md", content: "two" },
    ]);
    expect(duplicatePaths.ok).toBe(false);
    expect(duplicatePaths.responseCode).toBe("INVALID_EXPORT_PATH");

    const uppercaseExt = validateExportFiles([{ path: "notes/README.MD", content: "# OK\n" }]);
    expect(uppercaseExt.ok).toBe(true);
  });

  it("computes deterministic canonical SHA-256 independent of input ordering and surrounding whitespace", async () => {
    const h1 = await computeCanonicalExportHash([
      { path: "b.md", content: "two" },
      { path: "a.md", content: "one" },
    ]);
    const h2 = await computeCanonicalExportHash([
      { path: " a.md ", content: "one" },
      { path: "b.md ", content: "two" },
    ]);
    expect(h1).toBe(h2);
  });

  it("returns no-op on identical hash and rate-limits above 5 exports/24h", () => {
    expect(canExportGit("abc", "abc", 0)).toEqual({
      allowed: false,
      statusCode: 200,
      responseCode: "NO_CHANGES_TO_EXPORT",
    });
    expect(canExportGit("abc", "def", 5)).toEqual({
      allowed: false,
      statusCode: 429,
      responseCode: "EXPORT_RATE_LIMITED",
    });
    expect(canExportGit("abc", "def", 4)).toEqual({
      allowed: true,
      statusCode: 200,
      responseCode: "OK",
    });
  });
});
