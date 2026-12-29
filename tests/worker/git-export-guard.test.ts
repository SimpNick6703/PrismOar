import { describe, expect, it } from "vitest";
import {
  canExportGit,
  computeCanonicalExportHash,
  MAX_PATH_DEPTH,
  MAX_PATH_LENGTH,
  MAX_TOTAL_DIRECTORIES,
  validateAndEncodeExportFiles,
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

    // 500 lines with a trailing newline is 500 logical lines (allowed).
    const exact500WithTrailingLf = `${new Array<string>(500).fill("line").join("\n")}\n`;
    expect(validateExportFiles([{ path: "exact.log", content: exact500WithTrailingLf }]).ok).toBe(true);

    // 501 lines with a trailing newline exceeds MAX_LINES_PER_FILE (rejected).
    const over500WithTrailingLf = `${new Array<string>(501).fill("line").join("\n")}\n`;
    const overRes = validateExportFiles([{ path: "over.log", content: over500WithTrailingLf }]);
    expect(overRes.ok).toBe(false);
    expect(overRes.responseCode).toBe("EXPORT_SIZE_LIMIT_EXCEEDED");

    // Bare CR-only line endings must also be counted and capped at 500 lines.
    const crOnly501 = new Array<string>(501).fill("line").join("\r");
    const crRes = validateExportFiles([{ path: "cr.log", content: crOnly501 }]);
    expect(crRes.ok).toBe(false);
    expect(crRes.responseCode).toBe("EXPORT_SIZE_LIMIT_EXCEEDED");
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

    // Code-unit ordering places uppercase 'B' (0x42) before lowercase 'a' (0x61),
    // independent of host localeCompare rules.
    const mixedHash = await computeCanonicalExportHash([
      { path: "a.md", content: "lower" },
      { path: "B.md", content: "upper" },
    ]);
    const expectedCanonical = "B.md\n5\nupper\n---\na.md\n5\nlower";
    const expectedDigest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(expectedCanonical),
    );
    const expectedHex = Array.from(new Uint8Array(expectedDigest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    expect(mixedHash).toBe(expectedHex);
  });

  it("returns pre-encoded UTF-8 bytes from validateAndEncodeExportFiles while preserving strict validateExportFiles output and multi-byte canonical hash parity", async () => {
    const encoder = new TextEncoder();
    // Multi-byte UTF-8 content (2-byte accented Latin, 3-byte CJK, 4-byte astral math symbol)
    // where UTF-16 code-unit length differs from UTF-8 byteLength.
    const multiByteContent = "caf\u00e9 \u65e5\u672c\u8a9e \u03c0 \u{1d400}\n";
    expect(multiByteContent.length).not.toBe(encoder.encode(multiByteContent).byteLength);

    const files = [
      { path: "notes/unicode.md", content: multiByteContent },
      { path: "empty.txt", content: "" },
    ] as const;

    expect(validateExportFiles(files)).toEqual({ ok: true });

    const validated = validateAndEncodeExportFiles(files);
    expect(validated.ok).toBe(true);
    if (!validated.ok) {
      throw new Error("Expected validateAndEncodeExportFiles to succeed.");
    }
    expect(validated.encodedFiles).toHaveLength(2);
    expect(validated.encodedFiles[0]?.contentBytes).toEqual(encoder.encode(multiByteContent));
    expect(validated.encodedFiles[1]?.contentBytes).toEqual(new Uint8Array(0));

    const hashFromStrings = await computeCanonicalExportHash(files);
    const hashFromEncoded = await computeCanonicalExportHash(validated.encodedFiles);
    expect(hashFromEncoded).toBe(hashFromStrings);

    // Must match legacy canonical format using UTF-16 content.length (not UTF-8 byteLength).
    const legacyCanonical =
      `empty.txt\n0\n\n---\nnotes/unicode.md\n${multiByteContent.length}\n${multiByteContent}`;
    const legacyDigest = await crypto.subtle.digest("SHA-256", encoder.encode(legacyCanonical));
    const legacyHex = Array.from(new Uint8Array(legacyDigest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    expect(hashFromEncoded).toBe(legacyHex);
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

  it("enforces MAX_PATH_LENGTH, MAX_PATH_DEPTH, MAX_TOTAL_DIRECTORIES, and file/dir prefix collisions", () => {
    expect(MAX_PATH_LENGTH).toBe(256);
    expect(MAX_PATH_DEPTH).toBe(8);
    expect(MAX_TOTAL_DIRECTORIES).toBe(32);

    const exactLengthPath = `${"a".repeat(MAX_PATH_LENGTH - 3)}.md`;
    expect(exactLengthPath.length).toBe(MAX_PATH_LENGTH);
    expect(validateExportFiles([{ path: exactLengthPath, content: "ok" }]).ok).toBe(true);

    const tooLongPath = `${"a".repeat(MAX_PATH_LENGTH - 2)}.md`;
    expect(tooLongPath.length).toBe(MAX_PATH_LENGTH + 1);
    const longRes = validateExportFiles([{ path: tooLongPath, content: "ok" }]);
    expect(longRes.ok).toBe(false);
    expect(longRes.responseCode).toBe("INVALID_EXPORT_PATH");

    const maxDepthPath = `${"d/".repeat(MAX_PATH_DEPTH - 1)}note.md`;
    expect(validateExportFiles([{ path: maxDepthPath, content: "ok" }]).ok).toBe(true);

    const tooDeepPath = `${"d/".repeat(MAX_PATH_DEPTH)}note.md`;
    const deepRes = validateExportFiles([{ path: tooDeepPath, content: "ok" }]);
    expect(deepRes.ok).toBe(false);
    expect(deepRes.responseCode).toBe("INVALID_EXPORT_PATH");

    const extremeDeepRes = validateExportFiles([
      { path: `${"a/".repeat(15_000)}note.md`, content: "hello" },
    ]);
    expect(extremeDeepRes.ok).toBe(false);
    expect(extremeDeepRes.responseCode).toBe("INVALID_EXPORT_PATH");

    // 16 files x 2 unique directories each = 32 unique directories (allowed).
    const exactDirsFiles = Array.from({ length: 16 }, (_, idx) => ({
      path: `g${idx}/sub/note.md`,
      content: `file ${idx}`,
    }));
    expect(validateExportFiles(exactDirsFiles).ok).toBe(true);

    // 11 files x 3 unique directories each = 33 unique directories (rejected).
    const tooManyDirsFiles = Array.from({ length: 11 }, (_, idx) => ({
      path: `g${idx}/a/b/note.md`,
      content: `file ${idx}`,
    }));
    const dirsRes = validateExportFiles(tooManyDirsFiles);
    expect(dirsRes.ok).toBe(false);
    expect(dirsRes.responseCode).toBe("INVALID_EXPORT_PATH");

    // File followed by directory of the same prefix.
    const fileThenDir = validateExportFiles([
      { path: "notes.md", content: "top" },
      { path: "notes.md/child.md", content: "nested" },
    ]);
    expect(fileThenDir.ok).toBe(false);
    expect(fileThenDir.responseCode).toBe("INVALID_EXPORT_PATH");

    // Directory followed by file of the same prefix.
    const dirThenFile = validateExportFiles([
      { path: "notes.md/child.md", content: "nested" },
      { path: "notes.md", content: "top" },
    ]);
    expect(dirThenFile.ok).toBe(false);
    expect(dirThenFile.responseCode).toBe("INVALID_EXPORT_PATH");
  });
});
