import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ChatPane } from "../../src/client/components/workspace/ChatPane.js";
import {
  parseSseEventBlock,
  streamWorkspaceTurn,
} from "../../src/client/components/workspace/turn-stream.js";

function createByteStream(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

describe("parseSseEventBlock", () => {
  it("parses event name, multi-line data, CRLF endings, and ignores comments", () => {
    expect(parseSseEventBlock(": keepalive\r\n")).toBeNull();
    expect(parseSseEventBlock("event: delta\r\n: ping\r\ndata: hello\r\ndata: world")).toEqual({
      event: "delta",
      data: "hello\nworld",
    });
    expect(parseSseEventBlock('data: {"ok":true}')).toEqual({
      event: "message",
      data: '{"ok":true}',
    });
  });
});

describe("streamWorkspaceTurn", () => {
  const samplePayload = {
    message: "Explain WAL",
    model: "sarvam-105b",
    contextLength: 128000,
    activeNodeContext: "start: SQLite WAL",
  };

  it("streams start, split UTF-8 delta frames, and done payloads", async () => {
    const sse = [
      'event: start\ndata: {"requestId":"req-1","threadId":"thr_1","userMessageId":"u1","assistantMessageId":"a1","model":"sarvam-105b"}',
      'event: delta\ndata: {"text":"Hello "}',
      'event: delta\ndata: {"text":"नमस्ते"}',
      'event: done\ndata: {"requestId":"req-1","title":"SQLite WAL","assistantMessage":{"id":"a1","contentText":"Hello नमस्ते","createdAt":1700000000000},"decision":{"model":"sarvam-prism","route":"on_topic","confidence":0.95,"offTopicProb":0.02}}',
      "",
    ].join("\r\n\r\n");

    const bytes = new TextEncoder().encode(sse);
    const hindiByte = bytes.indexOf(0xe0);
    const chunks = [
      bytes.slice(0, 60),
      bytes.slice(60, hindiByte + 1),
      bytes.slice(hindiByte + 1, hindiByte + 10),
      bytes.slice(hindiByte + 10),
    ];

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      expect(input).toBe("/api/threads/thr_1/turn");
      const headers = new Headers(init?.headers);
      expect(headers.get("Accept")).toBe("text/event-stream");
      expect(JSON.parse(String(init?.body ?? "{}"))).toEqual({
        ...samplePayload,
        stream: true,
      });
      return new Response(createByteStream(chunks), {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "X-Request-Id": "req-1",
        },
      });
    });

    const starts: string[] = [];
    const deltas: string[] = [];
    const res = await streamWorkspaceTurn(
      "thr_1",
      samplePayload,
      {
        onStart: (start) => starts.push(start.assistantMessageId),
        onDelta: (delta) => deltas.push(delta),
      },
      fetchMock,
    );

    expect(starts).toEqual(["a1"]);
    expect(deltas).toEqual(["Hello ", "नमस्ते"]);
    expect(res).toEqual({
      kind: "completed",
      requestId: "req-1",
      data: {
        title: "SQLite WAL",
        assistantMessage: {
          id: "a1",
          contentText: "Hello नमस्ते",
          createdAt: 1700000000000,
        },
        decision: {
          model: "sarvam-prism",
          route: "on_topic",
          confidence: 0.95,
          offTopicProb: 0.02,
        },
      },
    });
  });

  it("handles event: error, malformed done payload, and premature stream closure", async () => {
    const errorSse =
      'event: error\ndata: {"requestId":"req-err","responseCode":"TURN_UPSTREAM_FAILED","message":"Upstream timed out.","retryable":true}\n\n';
    const errRes = await streamWorkspaceTurn(
      "thr_1",
      samplePayload,
      { onDelta: () => {} },
      vi.fn<typeof fetch>(
        async () =>
          new Response(createByteStream([new TextEncoder().encode(errorSse)]), {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          }),
      ),
    );
    expect(errRes).toEqual({
      kind: "error",
      status: 502,
      requestId: "req-err",
      message: "Upstream timed out.",
    });

    const badDoneSse =
      'event: done\ndata: {"requestId":"req-bad","assistantMessage":{"createdAt":123}}\n\n';
    const badDoneRes = await streamWorkspaceTurn(
      "thr_1",
      samplePayload,
      { onDelta: () => {} },
      vi.fn<typeof fetch>(
        async () =>
          new Response(createByteStream([new TextEncoder().encode(badDoneSse)]), {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          }),
      ),
    );
    expect(badDoneRes).toEqual({
      kind: "error",
      status: 502,
      requestId: "req-bad",
      message: "Malformed final turn payload.",
    });

    const truncatedSse = 'event: delta\ndata: {"text":"partial"}\n\n';
    const truncatedRes = await streamWorkspaceTurn(
      "thr_1",
      samplePayload,
      { onDelta: () => {} },
      vi.fn<typeof fetch>(
        async () =>
          new Response(createByteStream([new TextEncoder().encode(truncatedSse)]), {
            status: 200,
            headers: { "Content-Type": "text/event-stream", "X-Request-Id": "req-trunc" },
          }),
      ),
    );
    expect(truncatedRes).toEqual({
      kind: "error",
      status: 502,
      requestId: "req-trunc",
      message: "Stream closed before the response completed.",
    });
  });

  it("falls back cleanly to JSON ApiEnvelope for pre-stream errors and JSON 200 replies", async () => {
    const preErrorRes = await streamWorkspaceTurn(
      "thr_1",
      samplePayload,
      { onDelta: () => {} },
      vi.fn<typeof fetch>(
        async () =>
          new Response(
            JSON.stringify({
              success: false,
              requestId: "req-402",
              timestamp: "2026-12-27T00:00:00.000Z",
              statusCode: 402,
              responseCode: "HOSTED_CREDITS_EXHAUSTED",
              message: "Daily hosted credit limit reached.",
              data: null,
              error: { code: "HOSTED_CREDITS_EXHAUSTED", retryable: false },
            }),
            { status: 402, headers: { "Content-Type": "application/json" } },
          ),
      ),
    );
    expect(preErrorRes).toEqual({
      kind: "error",
      status: 402,
      requestId: "req-402",
      message: "Daily hosted credit limit reached.",
    });

    const deltas: string[] = [];
    const jsonOkRes = await streamWorkspaceTurn(
      "thr_1",
      samplePayload,
      { onDelta: (d) => deltas.push(d) },
      vi.fn<typeof fetch>(
        async () =>
          new Response(
            JSON.stringify({
              success: true,
              requestId: "req-json",
              timestamp: "2026-12-27T00:00:00.000Z",
              statusCode: 200,
              responseCode: "OK",
              message: "Turn completed.",
              data: {
                title: "JSON Reply",
                assistantMessage: {
                  id: "a-json",
                  contentText: "Fallback body",
                  createdAt: 1700000000000,
                },
              },
              error: null,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      ),
    );
    expect(deltas).toEqual(["Fallback body"]);
    expect(jsonOkRes.kind).toBe("completed");
    if (jsonOkRes.kind === "completed") {
      expect(jsonOkRes.requestId).toBe("req-json");
      expect(jsonOkRes.data.assistantMessage.contentText).toBe("Fallback body");
    }
  });
});

describe("ChatPane streaming placeholder", () => {
  it("shows Streaming response... and hides Listen button while assistant text is empty", () => {
    const html = renderToStaticMarkup(
      createElement(ChatPane, {
        lastRequestId: "req-stream-1",
        activeTopicTitle: "WAL",
        signedIn: true,
        messages: [
          { id: "a-empty", role: "assistant", text: "", createdAtMs: 1700000000000 },
        ],
        sending: true,
        prefillRequest: null,
        onSubmitMessage: async () => true,
      }),
    );
    expect(html).toContain("Streaming response...");
    expect(html).not.toContain("ws-listen-btn");
  });
});
