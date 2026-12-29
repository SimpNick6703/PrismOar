import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ScrollableRegion } from "../../src/client/components/ScrollableRegion.js";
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

  it("delivers all start, delta, and done frames when CRLF delimiters split across chunk boundaries and with multi-line data", async () => {
    const encoder = new TextEncoder();
    const chunks = [
      encoder.encode(
        'id: 1\r\nevent: start\r\ndata: {"requestId":"req-crlf","threadId":"thr_1","userMessageId":"u1","assistantMessageId":"a1","model":"sarvam-105b"}\r\n\r',
      ),
      encoder.encode(
        '\nid: 2\r\nevent: delta\r\ndata: {\r\ndata: "text":"First "\r\ndata: }\r\n\r',
      ),
      encoder.encode(
        '\nevent: delta\rdata: {"text":"Second"}\r\r',
      ),
      encoder.encode(
        'event: done\r\ndata: {"requestId":"req-crlf","title":"Split CRLF","assistantMessage":{"id":"a1","contentText":"First Second","createdAt":1700000000000}}\r\n\r',
      ),
      encoder.encode("\n"),
    ];

    const starts: string[] = [];
    const deltas: string[] = [];
    const res = await streamWorkspaceTurn(
      "thr_1",
      samplePayload,
      {
        onStart: (start) => starts.push(start.requestId),
        onDelta: (delta) => deltas.push(delta),
      },
      vi.fn<typeof fetch>(
        async () =>
          new Response(createByteStream(chunks), {
            status: 200,
            headers: {
              "Content-Type": "text/event-stream; charset=utf-8",
              "X-Request-Id": "req-crlf",
            },
          }),
      ),
    );

    expect(starts).toEqual(["req-crlf"]);
    expect(deltas).toEqual(["First ", "Second"]);
    expect(res).toEqual({
      kind: "completed",
      requestId: "req-crlf",
      data: {
        title: "Split CRLF",
        assistantMessage: {
          id: "a1",
          contentText: "First Second",
          createdAt: 1700000000000,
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

  it("forwards AbortSignal to fetchImpl and returns kind=aborted when pre-aborted or aborted during fetch", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const fetchShouldNotRun = vi.fn<typeof fetch>();
    const preResult = await streamWorkspaceTurn(
      "thr_1",
      samplePayload,
      { onDelta: () => {} },
      fetchShouldNotRun,
      preAborted.signal,
    );
    expect(preResult).toEqual({ kind: "aborted", requestId: null });
    expect(fetchShouldNotRun).not.toHaveBeenCalled();

    const fetchController = new AbortController();
    let capturedSignal: AbortSignal | null | undefined;
    const abortingFetch = vi.fn<typeof fetch>(async (_input, init) => {
      capturedSignal = init?.signal;
      fetchController.abort();
      throw new DOMException("The operation was aborted.", "AbortError");
    });
    const fetchAbortResult = await streamWorkspaceTurn(
      "thr_1",
      samplePayload,
      { onDelta: () => {} },
      abortingFetch,
      fetchController.signal,
    );
    expect(capturedSignal).toBe(fetchController.signal);
    expect(fetchAbortResult).toEqual({ kind: "aborted", requestId: null });
  });

  it("cancels the stream reader and returns kind=aborted with requestId on mid-stream abort", async () => {
    const controller = new AbortController();
    let streamCancelled = false;
    let streamControllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;

    const controllableStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        streamControllerRef = ctrl;
        ctrl.enqueue(
          new TextEncoder().encode(
            'event: start\ndata: {"requestId":"req-mid","threadId":"thr_1","userMessageId":"u1","assistantMessageId":"a1","model":"sarvam-105b"}\n\n' +
              'event: delta\ndata: {"text":"Part 1"}\n\n',
          ),
        );
      },
      cancel() {
        streamCancelled = true;
      },
    });

    const deltas: string[] = [];
    const resultPromise = streamWorkspaceTurn(
      "thr_1",
      samplePayload,
      {
        onDelta: (delta) => {
          deltas.push(delta);
          if (delta === "Part 1") {
            controller.abort();
          }
        },
      },
      vi.fn<typeof fetch>(
        async () =>
          new Response(controllableStream, {
            status: 200,
            headers: {
              "Content-Type": "text/event-stream",
              "X-Request-Id": "req-mid",
            },
          }),
      ),
      controller.signal,
    );

    const result = await resultPromise;
    expect(streamControllerRef).not.toBeNull();
    expect(streamCancelled).toBe(true);
    expect(deltas).toEqual(["Part 1"]);
    expect(result).toEqual({ kind: "aborted", requestId: "req-mid" });
  });
});

describe("ScrollableRegion ariaBusy forwarding", () => {
  it("omits aria-busy when omitted or false and sets aria-busy=true on div and pre when enabled", () => {
    const defaultDiv = renderToStaticMarkup(
      createElement(ScrollableRegion, { label: "Log", role: "log" }, "body"),
    );
    expect(defaultDiv).toContain('<div class="scrollable-region" tabindex="0" role="log" aria-label="Log">body</div>');
    expect(defaultDiv).not.toContain("aria-busy");

    const falseDiv = renderToStaticMarkup(
      createElement(ScrollableRegion, { label: "Log", role: "log", ariaBusy: false }, "body"),
    );
    expect(falseDiv).not.toContain("aria-busy");

    const busyDiv = renderToStaticMarkup(
      createElement(
        ScrollableRegion,
        { label: "Log", role: "log", ariaLive: "polite", ariaBusy: true },
        "body",
      ),
    );
    expect(busyDiv).toContain(
      '<div class="scrollable-region" tabindex="0" role="log" aria-label="Log" aria-live="polite" aria-busy="true">body</div>',
    );

    const defaultPre = renderToStaticMarkup(
      createElement(ScrollableRegion, { as: "pre", label: "Code" }, "const x = 1;"),
    );
    expect(defaultPre).not.toContain("aria-busy");

    const busyPre = renderToStaticMarkup(
      createElement(ScrollableRegion, { as: "pre", label: "Code", ariaBusy: true }, "const x = 1;"),
    );
    expect(busyPre).toContain(
      '<pre class="scrollable-region" tabindex="0" role="region" aria-label="Code" aria-busy="true">const x = 1;</pre>',
    );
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
    expect(html).toContain(
      '<div class="scrollable-region msg-list ws-msg-scroll" tabindex="0" role="log" aria-label="Conversation history" aria-live="polite" aria-busy="true">',
    );
    expect(html).toContain('<div class="starter-meta" aria-hidden="true">Streaming response...</div>');
    expect(html).toContain(
      '<span class="sr-only" role="status" aria-live="polite" aria-atomic="true">Streaming response...</span>',
    );
  });

  it("toggles aria-busy on role=log, prevents nested role=status, and announces start, complete, and failure in sibling LiveAnnouncer", () => {
    const respondingHtml = renderToStaticMarkup(
      createElement(ChatPane, {
        lastRequestId: "req-stream-2",
        activeTopicTitle: "WAL",
        signedIn: true,
        messages: [
          { id: "a-1", role: "assistant", text: "", createdAtMs: 1700000000000 },
        ],
        sending: true,
        streamingMessageId: "a-1",
        streamStatusMessage: "Assistant is responding",
        prefillRequest: null,
        onSubmitMessage: async () => true,
      }),
    );
    expect(respondingHtml).toContain(
      '<span class="sr-only" role="status" aria-live="polite" aria-atomic="true">Assistant is responding</span>',
    );
    expect(respondingHtml).toContain('role="log" aria-label="Conversation history" aria-live="polite" aria-busy="true"');
    const logStart = respondingHtml.indexOf('role="log"');
    const formStart = respondingHtml.indexOf('<form class="compose-row"');
    expect(logStart).toBeGreaterThan(-1);
    expect(formStart).toBeGreaterThan(logStart);
    const logSubtree = respondingHtml.slice(logStart, formStart);
    expect(logSubtree).not.toContain('role="status"');
    expect(logSubtree).toContain('<div class="starter-meta" aria-hidden="true">Streaming response...</div>');

    const completedHtml = renderToStaticMarkup(
      createElement(ChatPane, {
        lastRequestId: "req-stream-2",
        activeTopicTitle: "WAL",
        signedIn: true,
        messages: [
          { id: "a-1", role: "assistant", text: "WAL appends frames sequentially.", createdAtMs: 1700000000000 },
        ],
        sending: false,
        streamingMessageId: null,
        streamStatusMessage: "Assistant response complete",
        prefillRequest: null,
        onSubmitMessage: async () => true,
      }),
    );
    expect(completedHtml).toContain(
      '<span class="sr-only" role="status" aria-live="polite" aria-atomic="true">Assistant response complete</span>',
    );
    expect(completedHtml).toContain(
      '<div class="scrollable-region msg-list ws-msg-scroll" tabindex="0" role="log" aria-label="Conversation history" aria-live="polite">',
    );
    expect(completedHtml).not.toContain('aria-busy="true"');

    const failedHtml = renderToStaticMarkup(
      createElement(ChatPane, {
        lastRequestId: "req-stream-3",
        activeTopicTitle: "WAL",
        signedIn: true,
        messages: [],
        sending: false,
        streamingMessageId: null,
        streamStatusMessage: "Assistant response failed",
        prefillRequest: null,
        onSubmitMessage: async () => true,
      }),
    );
    expect(failedHtml).toContain(
      '<span class="sr-only" role="status" aria-live="polite" aria-atomic="true">Assistant response failed</span>',
    );
    expect(failedHtml).not.toContain('aria-busy="true"');
  });
});
