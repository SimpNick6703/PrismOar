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

  it("computes deterministic canonical SHA-256 independent of input ordering", async () => {
    const h1 = await computeCanonicalExportHash([
      { path: "b.md", content: "two" },
      { path: "a.md", content: "one" },
    ]);
    const h2 = await computeCanonicalExportHash([
      { path: "a.md", content: "one" },
      { path: "b.md", content: "two" },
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
