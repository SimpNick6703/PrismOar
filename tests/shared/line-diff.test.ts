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
    expect(result.rows[2]).toEqual({
      kind: "add",
      leftLine: null,
      rightLine: 3,
      leftText: "",
      rightText: "inserted line",
    });
    expect(result.rows[3]).toEqual({
      kind: "equal",
      leftLine: 3,
      rightLine: 4,
      leftText: "line 3",
      rightText: "line 3",
    });
  });

  it("handles identical large inputs via prefix trimming with zero changes", () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `prompt line ${i + 1}`);
    const text = lines.join("\n");
    const result = computeSplitDiff(text, text, { hideUnchanged: false, contextLines: 2 });

    expect(result.changedCount).toBe(0);
    expect(result.rows).toHaveLength(2000);
    expect(result.rows[0]?.leftLine).toBe(1);
    expect(result.rows[1999]?.leftLine).toBe(2000);
    expect(result.rows[1999]?.rightLine).toBe(2000);
  });

  it("preserves exact 1-based line numbers across bounded Myers path for 1,200-line scattered edits", () => {
    const leftArr = Array.from({ length: 1200 }, (_, i) => `row-${i + 1}`);
    const rightArr = [...leftArr];
    // Edit near start and near end so trimmed middle slice exceeds 250,000 DP cells.
    rightArr[10] = "row-11-edited";
    rightArr.splice(600, 0, "row-inserted-mid");
    rightArr[1190] = "row-1190-edited";

    const start = performance.now();
    const result = computeSplitDiff(leftArr.join("\n"), rightArr.join("\n"), {
      hideUnchanged: false,
      contextLines: 2,
    });
    const elapsedMs = performance.now() - start;

    expect(result.changedCount).toBe(3);
    expect(result.rows.filter((r) => r.kind === "change")).toHaveLength(2);
    expect(result.rows.filter((r) => r.kind === "add")).toHaveLength(1);
    expect(result.rows.filter((r) => r.kind === "equal")).toHaveLength(1198);
    expect(result.rows[result.rows.length - 1]?.leftLine).toBe(1200);
    expect(result.rows[result.rows.length - 1]?.rightLine).toBe(1201);
    expect(elapsedMs).toBeLessThan(100);
  });

  it("falls back to bounded linear-space diff for 2,000 completely divergent lines", () => {
    const leftText = Array.from({ length: 2000 }, (_, i) => `old-line-${i + 1}`).join("\n");
    const rightText = Array.from({ length: 2000 }, (_, i) => `new-line-${i + 1}`).join("\n");

    const start = performance.now();
    const result = computeSplitDiff(leftText, rightText, { hideUnchanged: false, contextLines: 2 });
    const elapsedMs = performance.now() - start;

    expect(result.rows).toHaveLength(2000);
    expect(result.changedCount).toBe(2000);
    expect(result.rows[0]).toEqual({
      kind: "change",
      leftLine: 1,
      rightLine: 1,
      leftText: "old-line-1",
      rightText: "new-line-1",
    });
    expect(result.rows[1999]?.leftLine).toBe(2000);
    expect(result.rows[1999]?.rightLine).toBe(2000);
    expect(elapsedMs).toBeLessThan(100);
  });

  it("uses bounded linear fallback for oversized inputs and preserves 1-based line numbers", () => {
    const size = 1500;
    const leftArr = Array.from({ length: size }, (_, i) => `row-${i + 1}`);
    const rightArr = [...leftArr];
    rightArr[750] = "row-751-modified";
    rightArr.splice(751, 0, "row-inserted");

    const result = computeSplitDiff(leftArr.join("\n"), rightArr.join("\n"), {
      hideUnchanged: false,
      contextLines: 2,
    });

    expect(result.changedCount).toBe(2);
    expect(result.rows[0]).toEqual({
      kind: "equal",
      leftLine: 1,
      rightLine: 1,
      leftText: "row-1",
      rightText: "row-1",
    });
    const lastRow = result.rows[result.rows.length - 1];
    expect(lastRow).toEqual({
      kind: "equal",
      leftLine: size,
      rightLine: size + 1,
      leftText: `row-${size}`,
      rightText: `row-${size}`,
    });
    expect(
      result.rows.some((r) => r.kind === "change" && r.leftLine === 751 && r.rightLine === 751),
    ).toBe(true);
    expect(
      result.rows.some((r) => r.kind === "add" && r.leftLine === null && r.rightLine === 752),
    ).toBe(true);
  });

  it("sanitizes NaN, negative, and fractional contextLines without collapsing changed rows", () => {
    const left = "a\nb\nc\nd\ne";
    const right = "a\nb\nc-changed\nd\ne";

    for (const contextLines of [Number.NaN, -3, 1.5, Number.POSITIVE_INFINITY]) {
      const result = computeSplitDiff(left, right, { hideUnchanged: true, contextLines });
      expect(result.changedCount).toBe(1);
      expect(
        result.rows.some((r) => r.kind === "change" && r.leftText === "c" && r.rightText === "c-changed"),
      ).toBe(true);
    }

    const fractional = computeSplitDiff(left, right, { hideUnchanged: true, contextLines: 1.9 });
    expect(fractional.rows.filter((r) => r.kind === "equal")).toHaveLength(2);
  });

  it("covers both remove-tail and add-tail loops in linear fallback for unequal divergent inputs", () => {
    const leftLong = Array.from({ length: 600 }, (_, i) => `left-only-${i + 1}`).join("\n");
    const rightShort = Array.from({ length: 500 }, (_, i) => `right-only-${i + 1}`).join("\n");
    const removeTail = computeSplitDiff(leftLong, rightShort, { hideUnchanged: false, contextLines: 2 });

    expect(removeTail.rows).toHaveLength(600);
    expect(removeTail.changedCount).toBe(600);
    expect(removeTail.rows.filter((r) => r.kind === "change")).toHaveLength(500);
    expect(removeTail.rows.filter((r) => r.kind === "remove")).toHaveLength(100);
    expect(removeTail.rows[500]).toEqual({
      kind: "remove",
      leftLine: 501,
      rightLine: null,
      leftText: "left-only-501",
      rightText: "",
    });
    expect(removeTail.rows[599]).toEqual({
      kind: "remove",
      leftLine: 600,
      rightLine: null,
      leftText: "left-only-600",
      rightText: "",
    });

    const leftShort = Array.from({ length: 500 }, (_, i) => `old-item-${i + 1}`).join("\n");
    const rightLong = Array.from({ length: 600 }, (_, i) => `new-item-${i + 1}`).join("\n");
    const addTail = computeSplitDiff(leftShort, rightLong, { hideUnchanged: false, contextLines: 2 });

    expect(addTail.rows).toHaveLength(600);
    expect(addTail.changedCount).toBe(600);
    expect(addTail.rows.filter((r) => r.kind === "change")).toHaveLength(500);
    expect(addTail.rows.filter((r) => r.kind === "add")).toHaveLength(100);
    expect(addTail.rows[500]).toEqual({
      kind: "add",
      leftLine: null,
      rightLine: 501,
      leftText: "",
      rightText: "new-item-501",
    });
    expect(addTail.rows[599]).toEqual({
      kind: "add",
      leftLine: null,
      rightLine: 600,
      leftText: "",
      rightText: "new-item-600",
    });
  });
});
