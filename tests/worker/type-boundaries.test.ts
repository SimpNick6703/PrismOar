import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { computeSplitDiff } from "../../src/shared/line-diff.js";
import { parseFiniteNumber, parseRecord, parseString } from "../../src/shared/runtime-guards.js";
import { readBatchRows } from "../../src/worker/d1-rows.js";
import type { AppEnv } from "../../src/worker/env.js";
import {
  readBoundedJson,
  readBoundedJsonRecord,
  type AppVariables,
} from "../../src/worker/http-utils.js";

function createTestApp(): Hono<{ Bindings: AppEnv; Variables: AppVariables }> {
  const app = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();
  app.use("*", async (c, next) => {
    c.set("requestId", "req-test");
    await next();
  });
  app.post("/json", async (c) => {
    const parsed = await readBoundedJson(c, 1024);
    if (!parsed.ok) return parsed.response;
    return c.json({ data: parsed.data });
  });
  app.post("/record", async (c) => {
    const parsed = await readBoundedJsonRecord(c, 1024);
    if (!parsed.ok) return parsed.response;
    return c.json({ data: parsed.data });
  });
  return app;
}

describe("worker type boundaries", () => {
  describe("readBoundedJson and readBoundedJsonRecord", () => {
    it("parses valid JSON objects and returns null for arrays, primitives, malformed JSON, and empty bodies in readBoundedJsonRecord", async () => {
      const app = createTestApp();

      const validObj = await app.request("/record", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: "value", count: 2 }),
      });
      expect(validObj.status).toBe(200);
      expect(await validObj.json()).toEqual({ data: { key: "value", count: 2 } });

      const arrayBody = await app.request("/record", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify([1, 2, 3]),
      });
      expect(arrayBody.status).toBe(200);
      expect(await arrayBody.json()).toEqual({ data: null });

      const primitiveBody = await app.request("/record", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify("hello"),
      });
      expect(primitiveBody.status).toBe(200);
      expect(await primitiveBody.json()).toEqual({ data: null });

      const malformedBody = await app.request("/record", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{not-json",
      });
      expect(malformedBody.status).toBe(200);
      expect(await malformedBody.json()).toEqual({ data: null });

      const emptyBody = await app.request("/record", {
        method: "POST",
      });
      expect(emptyBody.status).toBe(200);
      expect(await emptyBody.json()).toEqual({ data: null });
    });

    it("preserves unknown JSON values in readBoundedJson and enforces maxBytes", async () => {
      const app = createTestApp();

      const arrayRes = await app.request("/json", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(["a", "b"]),
      });
      expect(arrayRes.status).toBe(200);
      expect(await arrayRes.json()).toEqual({ data: ["a", "b"] });

      const oversized = await app.request("/record", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pad: "x".repeat(2048) }),
      });
      expect(oversized.status).toBe(413);
    });
  });

  describe("readBatchRows", () => {
    const parseItem = (value: unknown): { readonly id: string; readonly count: number } | null => {
      const rec = parseRecord(value);
      if (rec === null) return null;
      const id = parseString(rec["id"]);
      const count = parseFiniteNumber(rec["count"]);
      if (id === null || count === null) return null;
      return { id, count };
    };

    it("returns empty array for undefined or empty D1Result", () => {
      expect(readBatchRows(undefined, parseItem)).toEqual([]);
      expect(
        readBatchRows(
          { success: true, results: [], meta: {} } as unknown as D1Result<unknown>,
          parseItem,
        ),
      ).toEqual([]);
    });

    it("filters out malformed rows while preserving valid typed rows", () => {
      const result = {
        success: true,
        results: [
          { id: "ok-1", count: 10 },
          { id: 999, count: 5 },
          null,
          { id: "ok-2", count: Number.NaN },
          { id: "ok-3", count: 20 },
        ],
        meta: {},
      } as unknown as D1Result<unknown>;

      expect(readBatchRows(result, parseItem)).toEqual([
        { id: "ok-1", count: 10 },
        { id: "ok-3", count: 20 },
      ]);
    });
  });

  describe("computeSplitDiff without non-null assertions", () => {
    it("computes unchanged, added, and removed rows cleanly", () => {
      const diff = computeSplitDiff(
        "a\nb\nc\nd\ne\nf\ng\nh\ni\nj",
        "a\nb\nx\nd\ne\nf\ng\nh\ni\ny",
        { hideUnchanged: false, contextLines: 2 },
      );
      expect(diff.changedCount).toBe(2);
      expect(diff.rows.length).toBeGreaterThanOrEqual(10);
    });
  });
});
