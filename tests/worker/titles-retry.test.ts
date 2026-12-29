import { describe, expect, it, vi } from "vitest";
import { generateThreadTitle, mergeChatUsage, sanitizeTitle } from "../../src/worker/titles.js";

describe("LLM thread title generation", () => {
  it("strips think blocks, emojis, quotes, trailing dashes, and caps at 5 words", () => {
    expect(sanitizeTitle('<think>reasoning here</think> "SQLite FTS5 Search Tuning Guide Now."')).toBe(
      "SQLite FTS5 Search Tuning Guide",
    );
    expect(sanitizeTitle("Diagnosing elevated 502 spike -")).toBe("Diagnosing elevated 502 spike");
    expect(sanitizeTitle("Diagnosing elevated 502 spike —")).toBe("Diagnosing elevated 502 spike");
  });

  it("uses max_tokens 256 and retries without reasoning_effort when first attempt is empty or 400", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (bodies.length === 1) {
        return new Response(
          JSON.stringify({
            model: "deepseek-reasoner",
            choices: [{ message: { content: "" }, finish_reason: "length" }],
            usage: { prompt_tokens: 20, completion_tokens: 256, total_tokens: 276 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          model: "deepseek-reasoner",
          choices: [{ message: { content: "Appointment Booking System Design" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 20, completion_tokens: 6, total_tokens: 26 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const result = await generateThreadTitle(
      { baseUrl: "https://api.sarvam.ai/v2", apiKey: "sk_test_12345", model: "deepseek-reasoner" },
      "how to make a system to book appointments?",
      "<role>Return <= 5 words.</role><context>{{first_message}}</context>",
      fetchMock,
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(bodies[0]?.["max_tokens"]).toBe(256);
    expect(bodies[0]?.["reasoning_effort"]).toBe("low");
    expect(bodies[1]?.["reasoning_effort"]).toBeUndefined();
    expect(result.source).toBe("auto");
    expect(result.title).toBe("Appointment Booking System Design");
    expect(result.usage).toEqual({
      promptTokens: 40,
      completionTokens: 262,
      totalTokens: 302,
    });
  });

  it("retries without reasoning_effort when the model returns 400 on reasoning_effort", async () => {
    let callCount = 0;
    const fetchMock = vi.fn<typeof fetch>(async () => {
      callCount += 1;
      if (callCount === 1) {
        return new Response(JSON.stringify({ error: "unsupported reasoning_effort" }), { status: 400 });
      }
      return new Response(
        JSON.stringify({
          model: "custom-chat",
          choices: [{ message: { content: "Damage Formula Study Guide" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const result = await generateThreadTitle(
      { baseUrl: "https://api.sarvam.ai/v2", apiKey: "sk_test_12345", model: "custom-chat" },
      "Explain damage calculation formula",
      "{{first_message}}",
      fetchMock,
    );
    expect(callCount).toBe(2);
    expect(result.source).toBe("auto");
    expect(result.title).toBe("Damage Formula Study Guide");
    expect(result.usage).toEqual({
      promptTokens: 10,
      completionTokens: 4,
      totalTokens: 14,
    });
  });

  it("preserves accumulated usage when falling back after an empty first attempt and failed second attempt", async () => {
    expect(
      mergeChatUsage(undefined, { promptTokens: 12, completionTokens: 8, totalTokens: 20 }),
    ).toEqual({ promptTokens: 12, completionTokens: 8, totalTokens: 20 });
    expect(
      mergeChatUsage(
        { promptTokens: 12, completionTokens: 8, totalTokens: 20 },
        { promptTokens: 15, completionTokens: 5, totalTokens: 20 },
      ),
    ).toEqual({ promptTokens: 27, completionTokens: 13, totalTokens: 40 });

    let callCount = 0;
    const fetchMock = vi.fn<typeof fetch>(async () => {
      callCount += 1;
      if (callCount === 1) {
        return new Response(
          JSON.stringify({
            model: "deepseek-reasoner",
            choices: [{ message: { content: "" }, finish_reason: "length" }],
            usage: { prompt_tokens: 25, completion_tokens: 256, total_tokens: 281 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("upstream failure", { status: 502 });
    });

    const result = await generateThreadTitle(
      { baseUrl: "https://api.sarvam.ai/v2", apiKey: "sk_test_12345", model: "deepseek-reasoner" },
      "Compare Cloudflare D1 and Turso latency",
      "{{first_message}}",
      fetchMock,
    );

    expect(callCount).toBe(2);
    expect(result.source).toBe("fallback");
    expect(result.title).toBe("Compare Cloudflare D1 and Turso");
    expect(result.usage).toEqual({
      promptTokens: 25,
      completionTokens: 256,
      totalTokens: 281,
    });
  });
});
