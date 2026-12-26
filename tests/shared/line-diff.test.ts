import { describe, expect, it } from "vitest";
import { computeSplitDiff } from "../../src/shared/line-diff.js";

describe("line-diff split viewer", () => {
  it("handles empty inputs cleanly", () => {
    const result = computeSplitDiff("", "", { hideUnchanged: true, contextLines: 3 });
    expect(result.rows).toEqual([]);
    expect(result.changedCount).toBe(0);
  });

  it("normalizes CRLF and identifies added/removed/equal rows", () => {
    const left = "alpha\r\nbeta\r\ngamma\r\n";
    const right = "alpha\nbeta-updated\ngamma\ndelta\n";
    const result = computeSplitDiff(left, right, { hideUnchanged: false, contextLines: 3 });

    expect(result.changedCount).toBeGreaterThanOrEqual(2);
    expect(result.rows.some((r) => r.kind === "change" && r.leftText === "beta" && r.rightText === "beta-updated")).toBe(true);
    expect(result.rows.some((r) => r.kind === "add" && r.rightText === "delta")).toBe(true);
  });

  it("folds long unchanged stretches when hideUnchanged is enabled", () => {
    const unchanged = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
    const left = unchanged.join("\n");
    const right = [...unchanged.slice(0, 10), "line 11 edited", ...unchanged.slice(11)].join("\n");

    const folded = computeSplitDiff(left, right, { hideUnchanged: true, contextLines: 2 });
    const expanded = computeSplitDiff(left, right, { hideUnchanged: false, contextLines: 2 });

    expect(folded.rows.some((r) => r.kind === "collapsed")).toBe(true);
    expect(folded.rows.length).toBeLessThan(expanded.rows.length);
  });

  it("aligns mid-file insertions with LCS so following lines stay equal", () => {
    const left = "line 1\nline 2\nline 3\nline 4\nline 5";
    const right = "line 1\nline 2\ninserted line\nline 3\nline 4\nline 5";
    const result = computeSplitDiff(left, right, { hideUnchanged: false, contextLines: 2 });

    expect(result.changedCount).toBe(1);
    expect(result.rows.filter((r) => r.kind === "add")).toHaveLength(1);
    expect(result.rows.filter((r) => r.kind === "equal")).toHaveLength(5);
  });
});
