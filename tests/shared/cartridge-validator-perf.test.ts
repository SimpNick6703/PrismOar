import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LIMITS,
  validateBundle,
  validateFileEntry,
  type BundleFile,
  type CartridgeBundle,
} from "../../src/shared/cartridge-schema.js";

function makeBundle(files: readonly BundleFile[]): CartridgeBundle {
  return {
    id: "perf-bundle",
    title: "Perf Bundle",
    mode: "diagnose",
    graph: {
      nodes: [{ id: "start", label: "Start", kind: "symptom" }],
      edges: [],
    },
    files,
  };
}

function countNewlineSplits(calls: readonly (readonly unknown[])[]): number {
  return calls.filter((args) => Object.is(args[0], "\n")).length;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("cartridge-validator single-pass metrics and parity regressions", () => {
  it("encodes each file to UTF-8 once and counts .diff lines once during validateBundle", () => {
    const diffContent = "+added line 1\n+added line 2\n-removed line 3\n";
    const mdContent = "# Title\nBody line 1\nBody line 2\n";
    const txtContent = "plain line 1\r\nplain line 2\r\n";

    const encodeSpy = vi.spyOn(TextEncoder.prototype, "encode");
    const splitSpy = vi.spyOn(String.prototype, "split");

    const bundle = makeBundle([
      { path: "patches/change.diff", content: diffContent },
      { path: "notes/readme.md", content: mdContent },
      { path: "logs/out.txt", content: txtContent },
    ]);

    const result = validateBundle(bundle);
    expect(result.valid).toBe(true);

    // Exactly one UTF-8 encode per file entry.
    expect(encodeSpy).toHaveBeenCalledTimes(3);
    expect(encodeSpy.mock.calls.map((args) => args[0])).toEqual([
      diffContent,
      mdContent,
      txtContent,
    ]);

    // countLines splits on "\n" once per non-empty file (once for .diff, once for .md, once for .txt).
    expect(countNewlineSplits(splitSpy.mock.calls)).toBe(3);
  });

  it("does not count lines for non-.diff files during validateFileEntry", () => {
    const encodeSpy = vi.spyOn(TextEncoder.prototype, "encode");
    const splitSpy = vi.spyOn(String.prototype, "split");

    const mdResult = validateFileEntry({
      path: "notes/guide.md",
      content: "line 1\nline 2\nline 3\n",
    });
    expect(mdResult.valid).toBe(true);
    expect(encodeSpy).toHaveBeenCalledTimes(1);
    expect(countNewlineSplits(splitSpy.mock.calls)).toBe(0);

    const diffResult = validateFileEntry({
      path: "patches/fix.diff",
      content: "+line 1\n+line 2\n",
    });
    expect(diffResult.valid).toBe(true);
    expect(encodeSpy).toHaveBeenCalledTimes(2);
    expect(countNewlineSplits(splitSpy.mock.calls)).toBe(1);
  });

  it("returns BUNDLE_TOO_LARGE before counting lines on a non-.diff file", () => {
    const splitSpy = vi.spyOn(String.prototype, "split");

    // 20 files * 260,000 bytes = 5,200,000 bytes (<= maxBundleBytes 5,242,880), each 1 line.
    const files: BundleFile[] = Array.from({ length: 20 }, (_, idx) => ({
      path: `notes/part-${idx}.md`,
      content: "a".repeat(260_000),
    }));
    // 21st file pushes total bytes to 5,250,000 (> 5,242,880) AND has > maxExportLines lines.
    files.push({
      path: "notes/overflow.md",
      content: "x".repeat(48_000) + "\n".repeat(2_050),
    });

    const result = validateBundle(makeBundle(files));
    expect(result.valid).toBe(false);
    expect(result.code).toBe("BUNDLE_TOO_LARGE");

    // Only the first 20 files had their lines counted; the 21st failed on BUNDLE_TOO_LARGE first.
    expect(countNewlineSplits(splitSpy.mock.calls)).toBe(20);
  });

  it("preserves exact error precedence across DUPLICATE_PATH, FILE_TOO_LARGE, DIFF_TOO_LONG, BUNDLE_TOO_LARGE, and EXPORT_TOO_MANY_LINES", () => {
    // DUPLICATE_PATH wins over FILE_TOO_LARGE on the duplicate entry.
    const dupResult = validateBundle(
      makeBundle([
        { path: "notes/a.md", content: "ok\n" },
        { path: "notes/a.md", content: "x".repeat(LIMITS.maxFileBytes + 1) },
      ]),
    );
    expect(dupResult.valid).toBe(false);
    expect(dupResult.code).toBe("DUPLICATE_PATH");

    // FILE_TOO_LARGE wins over DIFF_TOO_LONG when a .diff exceeds both byte and line limits.
    const fileTooLargeDiff = validateBundle(
      makeBundle([
        {
          path: "patches/huge.diff",
          content: ("+".repeat(1_000) + "\n").repeat(LIMITS.maxDiffLines + 5),
        },
      ]),
    );
    expect(fileTooLargeDiff.valid).toBe(false);
    expect(fileTooLargeDiff.code).toBe("FILE_TOO_LARGE");

    // DIFF_TOO_LONG wins over BUNDLE_TOO_LARGE / EXPORT_TOO_MANY_LINES.
    const fillerFiles: BundleFile[] = Array.from({ length: 20 }, (_, idx) => ({
      path: `notes/f-${idx}.md`,
      content: "a".repeat(262_000),
    }));
    const diffTooLongResult = validateBundle(
      makeBundle([
        ...fillerFiles,
        {
          path: "patches/long.diff",
          content: Array.from({ length: LIMITS.maxDiffLines + 1 }, (_, i) => `+${i}`).join("\n"),
        },
      ]),
    );
    expect(diffTooLongResult.valid).toBe(false);
    expect(diffTooLongResult.code).toBe("DIFF_TOO_LONG");

    // EXPORT_TOO_MANY_LINES triggers when bytes are within limits but total lines exceed maxExportLines.
    const exportLinesResult = validateBundle(
      makeBundle([
        {
          path: "patches/d1.diff",
          content: Array.from({ length: 500 }, (_, i) => `+${i}`).join("\n"),
        },
        {
          path: "patches/d2.diff",
          content: Array.from({ length: 500 }, (_, i) => `+${i}`).join("\n"),
        },
        {
          path: "notes/body.md",
          content: Array.from({ length: 1_001 }, (_, i) => `line ${i}`).join("\n"),
        },
      ]),
    );
    expect(exportLinesResult.valid).toBe(false);
    expect(exportLinesResult.code).toBe("EXPORT_TOO_MANY_LINES");
  });

  it("handles empty strings, CRLF endings, and multi-byte UTF-8 boundaries consistently", () => {
    const encodeSpy = vi.spyOn(TextEncoder.prototype, "encode");
    const splitSpy = vi.spyOn(String.prototype, "split");

    // Empty .diff and empty .md should succeed with 0 lines and 1 encode each, without recounting.
    const emptyBundle = makeBundle([
      { path: "patches/empty.diff", content: "" },
      { path: "notes/empty.md", content: "" },
    ]);
    expect(validateBundle(emptyBundle).valid).toBe(true);
    expect(encodeSpy).toHaveBeenCalledTimes(2);
    expect(countNewlineSplits(splitSpy.mock.calls)).toBe(0);

    // CRLF line endings: 500 lines in .diff is valid, 501 lines is DIFF_TOO_LONG.
    const crlf500 = Array.from({ length: 500 }, (_, i) => `+l${i}`).join("\r\n") + "\r\n";
    expect(validateBundle(makeBundle([{ path: "patches/ok.diff", content: crlf500 }])).valid).toBe(
      true,
    );
    const crlf501 = Array.from({ length: 501 }, (_, i) => `+l${i}`).join("\r\n") + "\r\n";
    const crlf501Result = validateBundle(
      makeBundle([{ path: "patches/too-long.diff", content: crlf501 }]),
    );
    expect(crlf501Result.valid).toBe(false);
    expect(crlf501Result.code).toBe("DIFF_TOO_LONG");

    // Multi-byte UTF-8: "é" is 2 bytes in UTF-8. 131,072 * 2 = 262,144 (exact maxFileBytes).
    const exactUtf8File = "é".repeat(LIMITS.maxFileBytes / 2);
    expect(
      validateBundle(makeBundle([{ path: "notes/utf8-ok.md", content: exactUtf8File }])).valid,
    ).toBe(true);

    const overUtf8File = exactUtf8File + "é";
    const overUtf8Result = validateBundle(
      makeBundle([{ path: "notes/utf8-big.md", content: overUtf8File }]),
    );
    expect(overUtf8Result.valid).toBe(false);
    expect(overUtf8Result.code).toBe("FILE_TOO_LARGE");

    // 3-byte UTF-8 CJK characters: "日" is 3 bytes.
    const cjkDiff = "日".repeat(100) + "\r\n" + "本".repeat(100) + "\r\n";
    expect(validateBundle(makeBundle([{ path: "patches/cjk.diff", content: cjkDiff }])).valid).toBe(
      true,
    );
  });
});
