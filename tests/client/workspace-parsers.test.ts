import { describe, expect, it } from "vitest";
import {
  parseCreditsSummary,
  parseModelsResponse,
  parseThreadDeletedResult,
  parseThreadDetail,
  parseThreadImportResult,
  parseThreadSummaries,
  parseThreadSummary,
  parseThreadUpdatedResult,
  parseTranscriptSearchHits,
  parseTurnResponse,
  wrapNodeLabel,
} from "../../src/client/components/workspace/parsers.js";

describe("workspace client parsers", () => {
  describe("parseThreadSummary and parseThreadSummaries", () => {
    it("parses valid thread summaries and arrays", () => {
      const valid = {
        id: "t-1",
        title: "Vectors",
        mode: "guided_chat",
        lastActivityAt: 1700000000,
      };
      expect(parseThreadSummary(valid)).toEqual(valid);
      expect(parseThreadSummaries([valid])).toEqual([valid]);
    });

    it("rejects missing fields, wrong primitive types, and non-arrays", () => {
      expect(parseThreadSummary(null)).toBeNull();
      expect(parseThreadSummary("not-an-object")).toBeNull();
      expect(parseThreadSummary({ id: "t-1", title: "Vectors", mode: "guided_chat" })).toBeNull();
      expect(
        parseThreadSummary({
          id: "t-1",
          title: "Vectors",
          mode: "guided_chat",
          lastActivityAt: Number.NaN,
        }),
      ).toBeNull();
      expect(
        parseThreadSummary({
          id: 123,
          title: "Vectors",
          mode: "guided_chat",
          lastActivityAt: 1700000000,
        }),
      ).toBeNull();
      expect(parseThreadSummaries("not-an-array")).toBeNull();
      expect(parseThreadSummaries([{ id: "t-1" }])).toBeNull();
    });
  });

  describe("parseModelsResponse", () => {
    it("parses models with and without optional fields", () => {
      const payload = {
        models: [
          { id: "openrouter/model-a" },
          { id: "openrouter/model-b", displayName: "Model B", contextLength: 128000 },
        ],
      };
      expect(parseModelsResponse(payload)).toEqual({
        models: [
          { id: "openrouter/model-a", displayName: undefined, contextLength: undefined },
          { id: "openrouter/model-b", displayName: "Model B", contextLength: 128000 },
        ],
      });
    });

    it("rejects malformed model payloads", () => {
      expect(parseModelsResponse(null)).toBeNull();
      expect(parseModelsResponse({ models: "bad" })).toBeNull();
      expect(parseModelsResponse({ models: [{ id: 123 }] })).toBeNull();
      expect(
        parseModelsResponse({ models: [{ id: "m-1", displayName: 42 }] }),
      ).toBeNull();
      expect(
        parseModelsResponse({ models: [{ id: "m-1", contextLength: "128000" }] }),
      ).toBeNull();
      expect(
        parseModelsResponse({ models: [{ id: "m-1", contextLength: Number.POSITIVE_INFINITY }] }),
      ).toBeNull();
    });
  });

  describe("parseCreditsSummary", () => {
    it("parses valid credit summaries and rejects invalid values", () => {
      expect(parseCreditsSummary({ percentUsed: 12.5, byokSaved: true })).toEqual({
        percentUsed: 12.5,
        byokSaved: true,
      });
      expect(parseCreditsSummary(null)).toBeNull();
      expect(parseCreditsSummary({ percentUsed: "12.5", byokSaved: true })).toBeNull();
      expect(parseCreditsSummary({ percentUsed: Number.NaN, byokSaved: false })).toBeNull();
      expect(parseCreditsSummary({ percentUsed: 10, byokSaved: "yes" })).toBeNull();
    });
  });

  describe("parseThreadDetail", () => {
    it("parses valid thread detail payloads", () => {
      const detail = {
        thread: { id: "t-1", title: "Vectors" },
        messages: [
          { id: "m-1", role: "user", contentText: "Hello", createdAt: 100 },
          { id: "m-2", role: "assistant", contentText: "Hi", createdAt: 101 },
        ],
      };
      expect(parseThreadDetail(detail)).toEqual(detail);
    });

    it("rejects missing thread metadata or malformed messages", () => {
      expect(parseThreadDetail(null)).toBeNull();
      expect(parseThreadDetail({ thread: null, messages: [] })).toBeNull();
      expect(parseThreadDetail({ thread: { id: "t-1" }, messages: [] })).toBeNull();
      expect(parseThreadDetail({ thread: { id: "t-1", title: "T" }, messages: "bad" })).toBeNull();
      expect(
        parseThreadDetail({
          thread: { id: "t-1", title: "T" },
          messages: [{ id: "m-1", role: "user", contentText: "Hi", createdAt: "100" }],
        }),
      ).toBeNull();
    });
  });

  describe("parseTurnResponse", () => {
    it("parses turns with omitted, null, valid, and malformed decision", () => {
      const base = {
        title: "Vectors",
        assistantMessage: { id: "m-2", contentText: "Answer", createdAt: 200 },
      };
      expect(parseTurnResponse(base)).toEqual(base);

      expect(parseTurnResponse({ ...base, decision: null })).toEqual({
        ...base,
        decision: null,
      });

      const decision = {
        model: "prism-v1",
        route: "detour" as const,
        confidence: 0.91,
        offTopicProb: 0.85,
      };
      expect(parseTurnResponse({ ...base, decision })).toEqual({
        ...base,
        decision,
      });

      // Malformed decision falls back to null rather than rejecting the entire turn
      expect(
        parseTurnResponse({
          ...base,
          decision: { model: "prism-v1", route: "invalid_route", confidence: 0.5, offTopicProb: 0.5 },
        }),
      ).toEqual({
        ...base,
        decision: null,
      });
    });

    it("rejects missing title or malformed assistantMessage", () => {
      expect(parseTurnResponse(null)).toBeNull();
      expect(parseTurnResponse({ title: "T" })).toBeNull();
      expect(
        parseTurnResponse({
          title: 42,
          assistantMessage: { id: "m-2", contentText: "A", createdAt: 200 },
        }),
      ).toBeNull();
      expect(
        parseTurnResponse({
          title: "T",
          assistantMessage: { id: "m-2", contentText: "A", createdAt: "200" },
        }),
      ).toBeNull();
    });
  });

  describe("parseTranscriptSearchHits", () => {
    it("parses valid search hit arrays and rejects invalid shapes", () => {
      const hits = [
        { messageId: "m-1", snippet: "...vector..." },
        { messageId: "m-2", snippet: "...basis..." },
      ];
      expect(parseTranscriptSearchHits(hits)).toEqual(hits);
      expect(parseTranscriptSearchHits("not-an-array")).toBeNull();
      expect(parseTranscriptSearchHits([{ messageId: "m-1" }])).toBeNull();
      expect(parseTranscriptSearchHits([{ messageId: 1, snippet: "x" }])).toBeNull();
    });
  });

  describe("mutation result parsers", () => {
    it("parses thread updated, deleted, and import results", () => {
      expect(parseThreadUpdatedResult({ id: "t-1", updated: true })).toEqual({
        id: "t-1",
        updated: true,
      });
      expect(parseThreadUpdatedResult({ id: "t-1", updated: true, title: "Renamed" })).toEqual({
        id: "t-1",
        updated: true,
        title: "Renamed",
      });
      expect(parseThreadUpdatedResult({ id: "t-1", updated: true, title: 123 })).toBeNull();
      expect(parseThreadUpdatedResult({ id: "t-1", updated: "true" })).toBeNull();

      expect(parseThreadDeletedResult({ id: "t-1", deleted: true })).toEqual({
        id: "t-1",
        deleted: true,
      });
      expect(parseThreadDeletedResult({ id: "t-1", deleted: 1 })).toBeNull();

      expect(parseThreadImportResult({ id: "t-2", deduplicated: false })).toEqual({
        id: "t-2",
        deduplicated: false,
      });
      expect(parseThreadImportResult({ id: "t-2" })).toBeNull();
    });
  });

  describe("wrapNodeLabel", () => {
    it("never exceeds maxCharsPerLine or emits double-truncated ellipsis on narrow widths", () => {
      const wrapped = wrapNodeLabel("a bbbbb", 3, 2);
      expect(wrapped.truncated).toBe(true);
      expect(wrapped.lines.length).toBeLessThanOrEqual(2);
      for (const line of wrapped.lines) {
        expect(line.length).toBeLessThanOrEqual(3);
        expect(line).not.toBe("....");
      }
    });

    it("wraps long single words across all available maxLines", () => {
      const fitsInThree = wrapNodeLabel("a".repeat(50), 20, 3);
      expect(fitsInThree.lines).toHaveLength(3);
      expect(fitsInThree.truncated).toBe(false);
      for (const line of fitsInThree.lines) {
        expect(line.length).toBeLessThanOrEqual(20);
      }

      const overflowsThree = wrapNodeLabel("a".repeat(65), 20, 3);
      expect(overflowsThree.lines).toHaveLength(3);
      expect(overflowsThree.truncated).toBe(true);
      expect(overflowsThree.lines[2]?.endsWith("...")).toBe(true);
      for (const line of overflowsThree.lines) {
        expect(line.length).toBeLessThanOrEqual(20);
      }
    });
  });
});
