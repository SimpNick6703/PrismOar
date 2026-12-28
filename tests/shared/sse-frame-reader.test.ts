import { describe, expect, it } from "vitest";
import {
  createSseFrameParser,
  readSseFrames,
  type SseFrame,
} from "../../src/shared/sse-frame-reader.js";

function createChunkedStream(
  chunks: readonly string[],
  onCancel?: () => void,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (index >= chunks.length) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(chunks[index] ?? ""));
        index += 1;
      },
      cancel() {
        onCancel?.();
      },
    },
    new CountQueuingStrategy({ highWaterMark: 0 }),
  );
}

describe("sse-frame-reader", () => {
  it("preserves trailing CR across chunk boundaries so split CRLF delimiters never drop frames", () => {
    const parser = createSseFrameParser();
    const frames: SseFrame[] = [];

    // Split \r\n\r\n right between \r\n\r and \n
    frames.push(...parser.push('event: delta\r\ndata: {"text":"Hello "}\r\n\r'));
    expect(frames).toHaveLength(0);

    frames.push(...parser.push('\nevent: delta\r\ndata: {"text":"world"}\r\n\r\n'));
    frames.push(...parser.flush());

    expect(frames).toEqual([
      { event: "delta", data: '{"text":"Hello "}' },
      { event: "delta", data: '{"text":"world"}' },
    ]);
  });

  it("handles standalone CR line endings and consecutive CR chunks", () => {
    const parser = createSseFrameParser();
    const frames: SseFrame[] = [];

    frames.push(...parser.push("data: first\r"));
    frames.push(...parser.push("\rdata: second\r\r"));
    frames.push(...parser.flush());

    expect(frames).toEqual([
      { event: "message", data: "first" },
      { event: "message", data: "second" },
    ]);
  });

  it("joins multi-line data fields with LF, tracks event names, and ignores comments", () => {
    const parser = createSseFrameParser();
    const raw = [
      ": keepalive comment",
      "event: custom",
      "id: evt-1",
      "data: line 1",
      "data:  line 2 with leading space",
      "data:",
      "",
      "data: default event",
      "",
    ].join("\n");

    const frames = [...parser.push(raw), ...parser.flush()];
    expect(frames).toEqual([
      {
        event: "custom",
        id: "evt-1",
        data: "line 1\n line 2 with leading space\n",
      },
      {
        event: "message",
        id: "evt-1",
        data: "default event",
      },
    ]);
  });

  it("enforces maxLineChars and maxEventDataChars limits", () => {
    const lineParser = createSseFrameParser({ maxLineChars: 16 });
    expect(() => lineParser.push("data: 12345678901234567\n\n")).toThrow(/exceeds/i);

    const dataParser = createSseFrameParser({ maxLineChars: 64, maxEventDataChars: 10 });
    expect(() => dataParser.push("data: 123456\ndata: 789012\n\n")).toThrow(/exceeds/i);
  });

  it("reads frames from a ReadableStream, enforces maxBytes, and cancels on early stop", async () => {
    let canceled = false;
    const stream = createChunkedStream(
      ["data: first\r\n\r", "\ndata: second\r\n\r\n", "data: third\r\n\r\n"],
      () => {
        canceled = true;
      },
    );

    const received: SseFrame[] = [];
    const result = await readSseFrames(
      stream,
      (frame) => {
        received.push(frame);
        if (frame.data === "second") {
          return false;
        }
      },
      { maxBytes: 1024, maxLineChars: 256 },
    );

    expect(received).toEqual([
      { event: "message", data: "first" },
      { event: "message", data: "second" },
    ]);
    expect(result.stoppedEarly).toBe(true);
    expect(canceled).toBe(true);

    let byteCapCanceled = false;
    const bigStream = createChunkedStream(
      ["data: 1234567890\n\n", "data: 1234567890\n\n"],
      () => {
        byteCapCanceled = true;
      },
    );
    await expect(
      readSseFrames(bigStream, () => {}, { maxBytes: 20 }),
    ).rejects.toThrow(/exceeds/i);
    expect(byteCapCanceled).toBe(true);
  });
});
