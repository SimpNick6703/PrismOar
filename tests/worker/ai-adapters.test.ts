import { describe, expect, it, vi } from "vitest";
import {
  buildEndpointUrl,
  createChatCompletion,
  fetchModels,
  filterChatModels,
  parseModelsResponse,
  streamChatCompletion,
} from "../../src/worker/providers/ai/openai-compat.js";
import {
  buildPrismSystemOneUrl,
  classifyTurnWithPrism,
  routeDecision,
} from "../../src/worker/providers/ai/sarvam-prism.js";
import {
  decodeBase64Audio,
  decodeBase64WithLookupTable,
  synthesizeSpeech,
} from "../../src/worker/providers/ai/bulbul.js";

describe("openai-compat adapter", () => {
  it("builds base-URL-clean endpoints without forcing /v2", () => {
    expect(buildEndpointUrl("https://ai.example.com/", "/models")).toBe(
      "https://ai.example.com/models",
    );
    expect(buildEndpointUrl("https://api.sarvam.ai/v2", "/chat/completions")).toBe(
      "https://api.sarvam.ai/v2/chat/completions",
    );
    expect(() => buildEndpointUrl("http://127.0.0.1:8080", "/models")).toThrow();
  });

  it("parses real /models metadata including context_length and capabilities", () => {
    const models = parseModelsResponse({
      data: [
        {
          id: "sarvam-105b",
          context_length: 131072,
          pricing: { prompt: 0.0001, completion: 0.0002 },
          reasoning: true,
          supports_tools: true,
          supports_image_input: false,
          supports_audio_input: false,
          endpoints: ["/chat/completions"],
          status: "active",
          whitelisted: true,
        },
        { id: "" },
      ],
    });
    expect(models).toHaveLength(1);
    expect(models[0]?.id).toBe("sarvam-105b");
    expect(models[0]?.contextLength).toBe(131072);
    expect(models[0]?.reasoning).toBe(true);
    expect(models[0]?.supportsTools).toBe(true);
  });

  it("sends User-Agent and redirect: manual on fetchModels and createChatCompletion", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("User-Agent")).toBe("PrismOar/1.0");
      expect(headers.get("Authorization")).toBe("Bearer test-key");
      expect(init?.redirect).toBe("manual");

      if (String(url).endsWith("/models")) {
        return new Response(
          JSON.stringify({ data: [{ id: "sarvam-105b", context_length: 128000 }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          model: "sarvam-105b",
          choices: [
            {
              message: { role: "assistant", content: "Hello learner." },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const models = await fetchModels(
      { baseUrl: "https://api.sarvam.ai/v2", apiKey: "test-key" },
      fetchMock,
    );
    expect(models[0]?.id).toBe("sarvam-105b");

    const completion = await createChatCompletion(
      { baseUrl: "https://api.sarvam.ai/v2", apiKey: "test-key" },
      {
        model: "sarvam-105b",
        messages: [
          {
            role: "user",
            content: "Explain CAP theorem",
            thought_signature: "strip-me",
          },
        ],
        reasoningEffort: "low",
      },
      fetchMock,
    );
    expect(completion.content).toBe("Hello learner.");
    expect(completion.usage.totalTokens).toBe(17);

    const chatCallBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as {
      messages: Array<Record<string, unknown>>;
      reasoning_effort?: string;
    };
    expect(chatCallBody.reasoning_effort).toBe("low");
    expect("thought_signature" in (chatCallBody.messages[0] ?? {})).toBe(false);
  });

  it("filters out decision, embedding, audio, moderation, and provisioned models by default", () => {
    const parsed = parseModelsResponse({
      data: [
        { id: "sarvam-105b", display_name: "Sarvam 105B", type: "chat", access: "standard", access_label: "Serverless", whitelisted: true, endpoints: ["/v2/chat/completions"] },
        { id: "glm5.3-flash", display_name: "GLM 5.3 Flash", type: "chat", access: "standard", whitelisted: true, endpoints: ["/chat/completions"] },
        { id: "sarvam-prism", type: "decision", access: "standard", whitelisted: true, endpoints: ["/v2/systemone"] },
        { id: "embeddinggemma-2", type: "embedding", access: "standard", whitelisted: true, endpoints: ["/embeddings"] },
        { id: "clef", type: "decision", endpoints: ["/v2/systemone"] },
        { id: "deepseekv4-pro", display_name: "DeepSeek V4 Pro", type: "chat", access: "provisioned", access_label: "Provisioned Throughput", whitelisted: false },
        { id: "omni-moderation-latest" },
      ],
    });
    const serverlessOnly = filterChatModels(parsed, false);
    expect(serverlessOnly.map((m) => m.id)).toEqual(["sarvam-105b", "glm5.3-flash"]);
    expect(serverlessOnly[0]?.displayName).toBe("Sarvam 105B");

    const withProvisioned = filterChatModels(parsed, true);
    expect(withProvisioned.map((m) => m.id)).toEqual([
      "sarvam-105b",
      "glm5.3-flash",
      "deepseekv4-pro",
    ]);
  });

  it("preserves prismoar-chat-v1, excludes dall-e-3 with empty endpoints, and always blocks unwhitelisted serverless models", () => {
    const parsed = parseModelsResponse({
      data: [
        { id: "prismoar-chat-v1", type: "chat", access: "standard", whitelisted: true, endpoints: ["/chat/completions"] },
        { id: "dall-e-3", endpoints: [] },
        { id: "restricted-serverless", type: "chat", access: "standard", whitelisted: false, endpoints: ["/chat/completions"] },
        { id: "provisioned-chat", type: "chat", access: "provisioned", whitelisted: false, endpoints: ["/chat/completions"] },
      ],
    });

    const standardOnly = filterChatModels(parsed, false);
    expect(standardOnly.map((m) => m.id)).toEqual(["prismoar-chat-v1"]);

    const withProvisioned = filterChatModels(parsed, true);
    expect(withProvisioned.map((m) => m.id)).toEqual(["prismoar-chat-v1", "provisioned-chat"]);
  });

  it("preserves query parameters, strips fragments, and avoids double slashes in buildEndpointUrl", () => {
    expect(buildEndpointUrl("https://api.example.com/v1?api-version=2024", "/models")).toBe(
      "https://api.example.com/v1/models?api-version=2024",
    );
    expect(buildEndpointUrl("https://api.example.com/v1/?api-version=2024", "chat/completions")).toBe(
      "https://api.example.com/v1/chat/completions?api-version=2024",
    );
    expect(buildEndpointUrl("https://api.example.com/v1#frag", "/models")).toBe(
      "https://api.example.com/v1/models",
    );
    expect(buildEndpointUrl("  https://api.example.com/v1?ver=1#frag  ", "//models")).toBe(
      "https://api.example.com/v1/models?ver=1",
    );
  });

  it("rejects oversized JSON responses across fetchModels, createChatCompletion, and streamChatCompletion JSON fallback", async () => {
    const oversizedModelsFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("{}", {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(128 * 1024),
        },
      }),
    );
    await expect(
      fetchModels({ baseUrl: "https://api.example.com/v1", apiKey: "k" }, oversizedModelsFetch),
    ).rejects.toThrow(/exceeds/i);

    const oversizedCompletionFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("{}", {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(1024 * 1024),
        },
      }),
    );
    await expect(
      createChatCompletion(
        { baseUrl: "https://api.example.com/v1", apiKey: "k" },
        { model: "m", messages: [{ role: "user", content: "hi" }] },
        oversizedCompletionFetch,
      ),
    ).rejects.toThrow(/exceeds/i);

    await expect(
      streamChatCompletion(
        { baseUrl: "https://api.example.com/v1", apiKey: "k" },
        { model: "m", messages: [{ role: "user", content: "hi" }] },
        () => {},
        oversizedCompletionFetch,
      ),
    ).rejects.toThrow(/exceeds/i);
  });

  it("clamps negative usage counters to non-negative integers in JSON and SSE completions", async () => {
    const jsonFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          model: "sarvam-105b",
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: -50, completion_tokens: -20, total_tokens: -70 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const jsonRes = await createChatCompletion(
      { baseUrl: "https://api.sarvam.ai/v2", apiKey: "k" },
      { model: "sarvam-105b", messages: [{ role: "user", content: "hi" }] },
      jsonFetch,
    );
    expect(jsonRes.usage).toEqual({ promptTokens: 0, completionTokens: 0, totalTokens: 0 });

    const ssePayload = [
      'data: {"model":"sarvam-105b","choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}',
      'data: {"model":"sarvam-105b","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":-5,"total_tokens":-15}}',
      "data: [DONE]",
      "",
    ].join("\n\n");
    const sseFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(ssePayload));
            controller.close();
          },
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      ),
    );
    const sseRes = await streamChatCompletion(
      { baseUrl: "https://api.sarvam.ai/v2", apiKey: "k" },
      { model: "sarvam-105b", messages: [{ role: "user", content: "hi" }] },
      () => {},
      sseFetch,
    );
    expect(sseRes.usage).toEqual({ promptTokens: 10, completionTokens: 0, totalTokens: 10 });
  });

  it("parses multi-line SSE data payloads and rejects event: error, JSON error payloads, and empty 200 streams with reader cancellation", async () => {
    const multiLineSse = [
      'data: {"model":"sarvam-105b","choices":[{"delta":',
      'data: {"content":"multi-line ok"},"finish_reason":"stop"}]}',
      "",
      "data: [DONE]",
      "",
    ].join("\n");
    const multiLineFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(multiLineSse));
            controller.close();
          },
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      ),
    );
    const deltas: string[] = [];
    const multiRes = await streamChatCompletion(
      { baseUrl: "https://api.sarvam.ai/v2", apiKey: "k" },
      { model: "sarvam-105b", messages: [{ role: "user", content: "hi" }] },
      (d) => {
        deltas.push(d);
      },
      multiLineFetch,
    );
    expect(deltas).toEqual(["multi-line ok"]);
    expect(multiRes.content).toBe("multi-line ok");

    // Upstream event: error must reject and cancel reader
    let errorEventCanceled = false;
    const errorEventFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode('event: error\ndata: {"message":"rate limited"}\n\n'),
            );
          },
          cancel() {
            errorEventCanceled = true;
          },
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      ),
    );
    await expect(
      streamChatCompletion(
        { baseUrl: "https://api.sarvam.ai/v2", apiKey: "k" },
        { model: "sarvam-105b", messages: [{ role: "user", content: "hi" }] },
        () => {},
        errorEventFetch,
      ),
    ).rejects.toThrow(/error/i);
    expect(errorEventCanceled).toBe(true);

    // JSON error payload inside SSE data frame must reject
    let jsonErrorCanceled = false;
    const jsonErrorFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode('data: {"error":{"message":"upstream overloaded"}}\n\n'),
            );
          },
          cancel() {
            jsonErrorCanceled = true;
          },
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      ),
    );
    await expect(
      streamChatCompletion(
        { baseUrl: "https://api.sarvam.ai/v2", apiKey: "k" },
        { model: "sarvam-105b", messages: [{ role: "user", content: "hi" }] },
        () => {},
        jsonErrorFetch,
      ),
    ).rejects.toThrow(/error/i);
    expect(jsonErrorCanceled).toBe(true);

    // Empty 200 SSE stream with no content and no completion marker must reject
    const emptyStreamFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(": keepalive only\n\n"));
            controller.close();
          },
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      ),
    );
    await expect(
      streamChatCompletion(
        { baseUrl: "https://api.sarvam.ai/v2", apiKey: "k" },
        { model: "sarvam-105b", messages: [{ role: "user", content: "hi" }] },
        () => {},
        emptyStreamFetch,
      ),
    ).rejects.toThrow(/without content or completion/i);
  });
});

describe("sarvam-prism adapter", () => {
  it("routes a decision with User-Agent and strict parsing", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("User-Agent")).toBe("PrismOar/1.0");
      expect(init?.redirect).toBe("manual");
      return new Response(
        JSON.stringify({
          route: "diagnose",
          confidence: 0.91,
          reasoning: "User shared a stack trace.",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const result = await routeDecision(
      { baseUrl: "https://api.sarvam.ai/v2", apiKey: "test-key" },
      { input: "Why is my worker throwing 1102?", candidates: ["diagnose", "guided_chat", "quest"] },
      fetchMock,
    );
    expect(result.route).toBe("diagnose");
    expect(result.confidence).toBeCloseTo(0.91);
  });

  it("calls Sarvam Prism /v2/systemone with typed choice/noul questions and parses calibrated probabilities", async () => {
    expect(buildPrismSystemOneUrl("https://api.sarvam.ai/v2")).toBe(
      "https://api.sarvam.ai/v2/systemone",
    );
    expect(buildPrismSystemOneUrl("https://api.sarvam.ai")).toBe(
      "https://api.sarvam.ai/v2/systemone",
    );

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      expect(String(url)).toBe("https://api.sarvam.ai/v2/systemone");
      const headers = new Headers(init?.headers);
      expect(headers.get("api-subscription-key")).toBe("prism-test-key");
      const body = JSON.parse(String(init?.body)) as {
        model: string;
        state: string;
        questions: { route: { type: string }; off_topic: { type: string } };
      };
      expect(body.model).toBe("sarvam-prism");
      expect(body.state).toContain("Tokens Explained");
      expect(body.questions.route.type).toBe("choice");
      expect(body.questions.off_topic.type).toBe("noul");

      return new Response(
        JSON.stringify({
          model: "sarvam-prism",
          answers: {
            route: {
              choice: "detour",
              probabilities: { on_topic: 0.08, detour: 0.87, clarify: 0.05 },
              top_option: "detour",
              confidence: 0.87,
            },
            off_topic: {
              noul: 0.91,
              probabilities: { yes: 0.91, no: 0.09 },
              top_option: "yes",
              confidence: 0.91,
            },
          },
          usage: { input_tokens: 38, output_tokens: 0 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const res = await classifyTurnWithPrism(
      { baseUrl: "https://api.sarvam.ai/v2", apiKey: "prism-test-key" },
      {
        topicTitle: "Tokens Explained",
        activeNodeContext: "checkpoint: Subwords",
        message: "Why is the sky blue?",
      },
      fetchMock,
    );
    expect(res.model).toBe("sarvam-prism");
    expect(res.route).toBe("detour");
    expect(res.confidence).toBeCloseTo(0.87);
    expect(res.offTopicProb).toBeCloseTo(0.91);
    expect(res.usage.inputTokens).toBe(38);
  });

  it("caps parseProbMap entries and rejects oversized Prism responses", async () => {
    const manyProbs: Record<string, number> = { on_topic: 0.9 };
    for (let i = 0; i < 40; i += 1) {
      manyProbs[`extra_${i}`] = 0.001;
    }
    const cappedFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          model: "sarvam-prism",
          answers: {
            route: {
              choice: "on_topic",
              probabilities: manyProbs,
              confidence: 0.9,
            },
            off_topic: { noul: 0.05 },
          },
          usage: { input_tokens: 10, output_tokens: 0 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const capped = await classifyTurnWithPrism(
      { baseUrl: "https://api.sarvam.ai/v2", apiKey: "prism-test-key" },
      { topicTitle: "Topic", activeNodeContext: "Node", message: "Question" },
      cappedFetch,
    );
    expect(Object.keys(capped.probabilities).length).toBeLessThanOrEqual(16);

    const oversizedFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("{}", {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(128 * 1024),
        },
      }),
    );
    await expect(
      classifyTurnWithPrism(
        { baseUrl: "https://api.sarvam.ai/v2", apiKey: "prism-test-key" },
        { topicTitle: "Topic", activeNodeContext: "Node", message: "Question" },
        oversizedFetch,
      ),
    ).rejects.toThrow(/exceeds/i);

    await expect(
      routeDecision(
        { baseUrl: "https://api.sarvam.ai/v2", apiKey: "prism-test-key" },
        { input: "help", candidates: ["a", "b"] },
        oversizedFetch,
      ),
    ).rejects.toThrow(/exceeds/i);
  });

  it("trims whitespace before checking /v2 in buildPrismSystemOneUrl and respects input.model override", async () => {
    expect(buildPrismSystemOneUrl("https://api.sarvam.ai/v2 ")).toBe(
      "https://api.sarvam.ai/v2/systemone",
    );
    expect(buildPrismSystemOneUrl("  https://api.sarvam.ai/v2/  ")).toBe(
      "https://api.sarvam.ai/v2/systemone",
    );

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { model: string };
      expect(body.model).toBe("custom-prism-v2");
      return new Response(
        JSON.stringify({
          model: "custom-prism-v2",
          answers: {
            route: { choice: "on_topic", confidence: 0.95 },
            off_topic: { noul: 0.05 },
          },
          usage: { input_tokens: 12, output_tokens: 2 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const res = await classifyTurnWithPrism(
      { baseUrl: "https://api.sarvam.ai/v2 ", apiKey: "prism-test-key", model: "config-prism" },
      {
        topicTitle: "Topic",
        activeNodeContext: "Node",
        message: "Question",
        model: "custom-prism-v2",
      },
      fetchMock,
    );
    expect(res.model).toBe("custom-prism-v2");
  });
});

describe("bulbul TTS adapter", () => {
  it("defaults to bulbul:v4-flash (language_code), prefers binary Accept, supports bulbul:v3, and blocks non-audio types", async () => {
    const wavBytes = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
    ]);
    const b64 = Buffer.from(wavBytes).toString("base64");
    const v4Fetch = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe("https://api.sarvam.ai/text-to-speech");
      const headers = new Headers(init?.headers);
      expect(headers.get("api-subscription-key")).toBe("test-key");
      const accept = headers.get("Accept") ?? "";
      expect(accept.indexOf("audio/mpeg")).toBeGreaterThanOrEqual(0);
      expect(accept.indexOf("audio/mpeg")).toBeLessThan(accept.indexOf("application/json"));
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body["language_code"]).toBe("hi-IN");
      expect(body["target_language_code"]).toBeUndefined();
      expect(body["model"]).toBe("bulbul:v4-flash");
      expect(body["enable_preprocessing"]).toBe(true);
      expect(body["output_audio_codec"]).toBe("mp3");
      expect(body["pace"]).toBe(1.1);
      return new Response(JSON.stringify({ audios: [b64] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const decoded = await synthesizeSpeech(
      { baseUrl: "https://api.sarvam.ai", apiKey: "test-key" },
      { text: "नमस्ते", language: "hi-IN", pace: 1.1 },
      v4Fetch,
    );
    expect(decoded.contentType).toBe("audio/wav");
    expect(Array.from(new Uint8Array(decoded.bytes))).toEqual(Array.from(wavBytes));

    const v3Fetch = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body["target_language_code"]).toBe("en-IN");
      expect(body["language_code"]).toBeUndefined();
      expect(body["model"]).toBe("bulbul:v3");
      expect(body["speaker"]).toBe("priya");
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      });
    });
    const audio = await synthesizeSpeech(
      { baseUrl: "https://api.sarvam.ai", apiKey: "test-key" },
      { text: "Hello", model: "bulbul:v3", voice: "priya" },
      v3Fetch,
    );
    expect(audio.contentType).toBe("audio/mpeg");
    expect(audio.headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(audio.headers["Cache-Control"]).toBe("no-store");

    const badFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("<script>alert(1)</script>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
    );
    await expect(
      synthesizeSpeech(
        { baseUrl: "https://api.sarvam.ai", apiKey: "test-key" },
        { text: "Hello" },
        badFetch,
      ),
    ).rejects.toThrow("Unsupported audio content type");
  });

  it("validates audio magic bytes in decodeBase64Audio, matches lookup-table fallback, and rejects oversized Bulbul responses", async () => {
    const wavBytes = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74,
    ]);
    const mp3Id3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x01]);
    const mp3SyncBytes = new Uint8Array([0xff, 0xfb, 0x90, 0x64]);
    const oggBytes = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02]);

    const samples: Array<{ readonly bytes: Uint8Array; readonly mime: string }> = [
      { bytes: wavBytes, mime: "audio/wav" },
      { bytes: mp3Id3Bytes, mime: "audio/mpeg" },
      { bytes: mp3SyncBytes, mime: "audio/mpeg" },
      { bytes: oggBytes, mime: "audio/ogg" },
    ];

    for (const sample of samples) {
      const b64 = Buffer.from(sample.bytes).toString("base64");
      const decoded = decodeBase64Audio(b64);
      expect(decoded.contentType).toBe(sample.mime);
      expect(new Uint8Array(decoded.bytes)).toEqual(sample.bytes);
      expect(decodeBase64WithLookupTable(b64)).toEqual(sample.bytes);
    }

    // Truncated 8-byte RIFF header without WAVE must be rejected
    const truncatedRiff = Buffer.from(
      new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00]),
    ).toString("base64");
    expect(() => decodeBase64Audio(truncatedRiff)).toThrow(/unrecognized audio/i);

    // Arbitrary non-audio payload must be rejected
    const htmlPayload = Buffer.from("<html>not audio</html>", "utf8").toString("base64");
    expect(() => decodeBase64Audio(htmlPayload)).toThrow(/unrecognized audio/i);

    // Oversized JSON and binary responses must be rejected
    const oversizedJsonFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("{}", {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(4 * 1024 * 1024),
        },
      }),
    );
    await expect(
      synthesizeSpeech(
        { baseUrl: "https://api.sarvam.ai", apiKey: "test-key" },
        { text: "Hello" },
        oversizedJsonFetch,
      ),
    ).rejects.toThrow(/exceeds/i);

    const oversizedBinaryFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(new Uint8Array([0x49, 0x44, 0x33]), {
        status: 200,
        headers: {
          "Content-Type": "audio/mpeg",
          "Content-Length": String(3 * 1024 * 1024),
        },
      }),
    );
    await expect(
      synthesizeSpeech(
        { baseUrl: "https://api.sarvam.ai", apiKey: "test-key" },
        { text: "Hello" },
        oversizedBinaryFetch,
      ),
    ).rejects.toThrow(/exceeds/i);
  });

  it("enforces strict RFC 4648 base64 validation in decodeBase64WithLookupTable", () => {
    const invalidInputs = ["===", "==", "AA=", "AAAA!=", "====", "A", "AAAAA", "AAAA!", "AA!=", "A==="];
    for (const bad of invalidInputs) {
      expect(() => decodeBase64WithLookupTable(bad), `expected "${bad}" to throw`).toThrow(
        /invalid base64/i,
      );
    }
    expect(Array.from(decodeBase64WithLookupTable("AA=="))).toEqual([0]);
    expect(Array.from(decodeBase64WithLookupTable("AA"))).toEqual([0]);
    expect(Array.from(decodeBase64WithLookupTable("AAA="))).toEqual([0, 0]);
    expect(Array.from(decodeBase64WithLookupTable("AAA"))).toEqual([0, 0]);
  });
});
