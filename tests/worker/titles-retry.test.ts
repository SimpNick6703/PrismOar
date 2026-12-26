import { describe, expect, it, vi } from "vitest";
import { generateThreadTitle, sanitizeTitle } from "../../src/worker/titles.js";

describe("LLM thread title generation", () => {
  it("strips think blocks, emojis, quotes, and caps at 5 words", () => {
    expect(sanitizeTitle('<think>reasoning here</think> "SQLite FTS5 Search Tuning Guide Now."')).toBe(
      "SQLite FTS5 Search Tuning Guide",
    );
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
  });
});
