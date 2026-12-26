import { describe, expect, it, vi } from "vitest";
import { moderateInput } from "../../src/worker/providers/moderation/openai-moderation.js";

describe("openai-moderation adapter", () => {
  it("passes clean input and sends User-Agent without forcing /v2", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      expect(String(url)).toBe("https://ai.example.com/moderations");
      const headers = new Headers(init?.headers);
      expect(headers.get("User-Agent")).toBe("PrismOar/1.0");
      expect(headers.get("Authorization")).toBe("Bearer mod-key");
      expect(init?.redirect).toBe("manual");
      return new Response(
        JSON.stringify({
          results: [{ flagged: false, categories: { violence: false } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const result = await moderateInput(
      {
        baseUrl: "https://ai.example.com",
        apiKey: "mod-key",
        model: "omni-moderation-latest",
        failMode: "closed",
      },
      "How do I design an idempotent webhook?",
      fetchMock,
    );
    expect(result.allowed).toBe(true);
    expect(result.flaggedCategories).toEqual([]);
  });

  it("blocks flagged input and lists flagged categories", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          results: [
            {
              flagged: true,
              categories: { "self-harm": true, harassment: false, violence: true },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const result = await moderateInput(
      {
        baseUrl: "https://ai.example.com",
        apiKey: "mod-key",
        model: "omni-moderation-latest",
        failMode: "closed",
      },
      "unsafe input",
      fetchMock,
    );
    expect(result.allowed).toBe(false);
    expect(result.responseCode).toBe("INPUT_FLAGGED");
    expect(result.statusCode).toBe(400);
    expect(result.flaggedCategories).toEqual(["self-harm", "violence"]);
  });

  it("fails closed with 503 when upstream errors and failMode is closed", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("boom", { status: 502 }),
    );
    const closed = await moderateInput(
      {
        baseUrl: "https://ai.example.com",
        apiKey: "mod-key",
        model: "omni-moderation-latest",
        failMode: "closed",
      },
      "hello",
      fetchMock,
    );
    expect(closed.allowed).toBe(false);
    expect(closed.statusCode).toBe(503);
    expect(closed.responseCode).toBe("MODERATION_UNAVAILABLE");

    const open = await moderateInput(
      {
        baseUrl: "https://ai.example.com",
        apiKey: "mod-key",
        model: "omni-moderation-latest",
        failMode: "open",
      },
      "hello",
      fetchMock,
    );
    expect(open.allowed).toBe(true);
    expect(open.degraded).toBe(true);
  });
});
