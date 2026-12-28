export interface SseFrame {
  readonly event: string;
  readonly data: string;
  readonly id?: string | undefined;
}

export interface SseFrameReaderOptions {
  readonly maxBytes?: number | undefined;
  readonly maxLineChars?: number | undefined;
  readonly maxEventDataChars?: number | undefined;
  readonly onChunkEnd?: (() => void | Promise<void>) | undefined;
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    "then" in value &&
    typeof value.then === "function"
  );
}

export interface SseFrameParser {
  push(chunk: string): SseFrame[];
  flush(): SseFrame[];
}

export interface ReadSseFramesResult {
  readonly totalBytes: number;
  readonly stoppedEarly: boolean;
}

/**
 * Creates an incremental, bounded Server-Sent Events frame parser.
 * Normalizes CRLF and standalone CR across chunk boundaries by holding a
 * trailing CR until the next chunk arrives so split CRLF delimiters never
 * merge or drop frames.
 */
export function createSseFrameParser(options: SseFrameReaderOptions = {}): SseFrameParser {
  const maxLineChars = options.maxLineChars;
  const maxEventDataChars = options.maxEventDataChars;

  let pendingCr = false;
  let lineBuffer = "";
  let currentEvent = "";
  let currentId: string | undefined;
  let dataLines: string[] = [];
  let currentDataChars = 0;

  const dispatchEvent = (out: SseFrame[]): void => {
    if (dataLines.length > 0) {
      out.push({
        event: currentEvent.length > 0 ? currentEvent : "message",
        data: dataLines.join("\n"),
        ...(currentId !== undefined ? { id: currentId } : {}),
      });
    }
    currentEvent = "";
    dataLines = [];
    currentDataChars = 0;
  };

  const processLine = (line: string, out: SseFrame[]): void => {
    if (maxLineChars !== undefined && line.length > maxLineChars) {
      throw new Error(`SSE line exceeds the ${maxLineChars}-character limit.`);
    }
    if (line.length === 0) {
      dispatchEvent(out);
      return;
    }
    if (line.startsWith(":")) {
      return;
    }
    const colonIdx = line.indexOf(":");
    let field: string;
    let value: string;
    if (colonIdx === -1) {
      field = line;
      value = "";
    } else {
      field = line.slice(0, colonIdx);
      const rawValue = line.slice(colonIdx + 1);
      value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
    }

    if (field === "data") {
      const addedChars = value.length + (dataLines.length > 0 ? 1 : 0);
      if (maxEventDataChars !== undefined && currentDataChars + addedChars > maxEventDataChars) {
        throw new Error(`SSE event data exceeds the ${maxEventDataChars}-character limit.`);
      }
      currentDataChars += addedChars;
      dataLines.push(value);
      return;
    }
    if (field === "event") {
      currentEvent = value;
      return;
    }
    if (field === "id" && !value.includes("\0")) {
      currentId = value;
    }
  };

  const feedNormalized = (normalized: string, out: SseFrame[]): void => {
    let cursor = 0;
    let newlineIdx = normalized.indexOf("\n", cursor);
    while (newlineIdx !== -1) {
      const segment = normalized.slice(cursor, newlineIdx);
      const line = lineBuffer.length > 0 ? lineBuffer + segment : segment;
      lineBuffer = "";
      processLine(line, out);
      cursor = newlineIdx + 1;
      newlineIdx = normalized.indexOf("\n", cursor);
    }
    if (cursor < normalized.length) {
      lineBuffer += normalized.slice(cursor);
      if (maxLineChars !== undefined && lineBuffer.length > maxLineChars) {
        throw new Error(`SSE line exceeds the ${maxLineChars}-character limit.`);
      }
    }
  };

  return {
    push(chunk: string): SseFrame[] {
      if (chunk.length === 0) {
        return [];
      }
      const out: SseFrame[] = [];
      let input = pendingCr ? `\r${chunk}` : chunk;
      pendingCr = false;
      if (input.endsWith("\r")) {
        pendingCr = true;
        input = input.slice(0, -1);
      }
      if (input.length > 0) {
        const normalized = input.includes("\r") ? input.replace(/\r\n?/g, "\n") : input;
        feedNormalized(normalized, out);
      }
      return out;
    },

    flush(): SseFrame[] {
      const out: SseFrame[] = [];
      if (pendingCr) {
        pendingCr = false;
        feedNormalized("\n", out);
      }
      if (lineBuffer.length > 0) {
        const tail = lineBuffer;
        lineBuffer = "";
        processLine(tail, out);
      }
      dispatchEvent(out);
      return out;
    },
  };
}

/**
 * Streams a UTF-8 SSE ReadableStream through a bounded frame parser and invokes
 * `onFrame` for each complete frame. Returning `false` from `onFrame` stops
 * reading early and cancels the underlying reader before releasing its lock.
 */
export async function readSseFrames(
  stream: ReadableStream<Uint8Array>,
  onFrame: (frame: SseFrame) => boolean | void | Promise<boolean | void>,
  options: SseFrameReaderOptions = {},
): Promise<ReadSseFramesResult> {
  const maxBytes = options.maxBytes;
  const onChunkEnd = options.onChunkEnd;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const parser = createSseFrameParser(options);
  let totalBytes = 0;
  let reachedEof = false;
  let stoppedEarly = false;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        reachedEof = true;
        break;
      }
      if (value === undefined || value.byteLength === 0) {
        continue;
      }
      totalBytes += value.byteLength;
      if (maxBytes !== undefined && totalBytes > maxBytes) {
        throw new Error(`SSE stream exceeds the ${maxBytes}-byte limit.`);
      }
      const decoded = decoder.decode(value, { stream: true });
      const frames = parser.push(decoded);
      for (const frame of frames) {
        const rawKeepGoing = onFrame(frame);
        const keepGoing = isPromiseLike(rawKeepGoing) ? await rawKeepGoing : rawKeepGoing;
        if (keepGoing === false) {
          if (onChunkEnd !== undefined) {
            const endRes = onChunkEnd();
            if (isPromiseLike(endRes)) {
              await endRes;
            }
          }
          stoppedEarly = true;
          return { totalBytes, stoppedEarly };
        }
      }
      if (onChunkEnd !== undefined) {
        const endRes = onChunkEnd();
        if (isPromiseLike(endRes)) {
          await endRes;
        }
      }
    }

    const tailText = decoder.decode();
    const tailFrames = [...parser.push(tailText), ...parser.flush()];
    for (const frame of tailFrames) {
      const rawKeepGoing = onFrame(frame);
      const keepGoing = isPromiseLike(rawKeepGoing) ? await rawKeepGoing : rawKeepGoing;
      if (keepGoing === false) {
        if (onChunkEnd !== undefined) {
          const endRes = onChunkEnd();
          if (isPromiseLike(endRes)) {
            await endRes;
          }
        }
        stoppedEarly = true;
        return { totalBytes, stoppedEarly };
      }
    }
    if (onChunkEnd !== undefined) {
      const endRes = onChunkEnd();
      if (isPromiseLike(endRes)) {
        await endRes;
      }
    }
    return { totalBytes, stoppedEarly };
  } finally {
    if (!reachedEof) {
      try {
        await reader.cancel();
      } catch {
        // Ignore cancellation errors on already-closed or synthetic streams.
      }
    }
    reader.releaseLock();
  }
}
