import type { ApiEnvelope } from "../../../shared/api-envelope.js";
import {
  parseApiEnvelope,
  parseRecord,
  parseString,
} from "../../../shared/runtime-guards.js";
import { getSessionByokKey, readCookie } from "../../api.js";
import { parseTurnResponse, type TurnResponseData } from "./parsers.js";

export interface StreamStartPayload {
  readonly requestId: string;
  readonly threadId: string;
  readonly userMessageId: string;
  readonly assistantMessageId: string;
  readonly model: string;
}

export interface StreamErrorPayload {
  readonly requestId: string | null;
  readonly responseCode: string | null;
  readonly message: string;
  readonly retryable: boolean;
}

export interface StreamTurnHandlers {
  readonly onStart?: (payload: StreamStartPayload) => void;
  readonly onDelta: (deltaText: string) => void;
}

export type StreamTurnResult =
  | {
      readonly kind: "completed";
      readonly requestId: string | null;
      readonly data: TurnResponseData;
    }
  | {
      readonly kind: "aborted";
      readonly requestId: string | null;
    }
  | {
      readonly kind: "error";
      readonly status: number;
      readonly requestId: string | null;
      readonly message: string;
    };

export interface ParsedSseEvent {
  readonly event: string;
  readonly data: string;
}

/**
 * Parses a single blank-line-delimited Server-Sent Events frame into event name
 * and joined data payload.
 */
export function parseSseEventBlock(rawBlock: string): ParsedSseEvent | null {
  let eventName = "message";
  const dataLines: string[] = [];

  for (const rawLine of rawBlock.split(/\r?\n/)) {
    if (rawLine.length === 0 || rawLine.startsWith(":")) {
      continue;
    }
    if (rawLine.startsWith("event:")) {
      const nextName = rawLine.slice(6).trim();
      if (nextName.length > 0) {
        eventName = nextName;
      }
    } else if (rawLine.startsWith("data:")) {
      dataLines.push(rawLine.slice(5).trimStart());
    }
  }

  if (dataLines.length === 0) {
    return null;
  }
  return { event: eventName, data: dataLines.join("\n") };
}

function parseStartPayload(raw: unknown): StreamStartPayload | null {
  const rec = parseRecord(raw);
  if (rec === null) return null;
  const requestId = parseString(rec["requestId"]);
  const threadId = parseString(rec["threadId"]);
  const userMessageId = parseString(rec["userMessageId"]);
  const assistantMessageId = parseString(rec["assistantMessageId"]);
  const model = parseString(rec["model"]);
  if (
    requestId === null ||
    threadId === null ||
    userMessageId === null ||
    assistantMessageId === null ||
    model === null
  ) {
    return null;
  }
  return { requestId, threadId, userMessageId, assistantMessageId, model };
}

function parseErrorPayload(raw: unknown): StreamErrorPayload | null {
  const rec = parseRecord(raw);
  if (rec === null) return null;
  const message = parseString(rec["message"]);
  if (message === null) return null;
  const requestId = parseString(rec["requestId"]);
  const responseCode = parseString(rec["responseCode"]);
  const retryable = rec["retryable"] === true;
  return { requestId, responseCode, message, retryable };
}

function parseDoneRequestId(raw: unknown): string | null {
  const rec = parseRecord(raw);
  return parseString(rec?.["requestId"]);
}

function extractFallbackError(envelope: ApiEnvelope<TurnResponseData> | null, fallback: string): string {
  const msg = envelope?.message?.trim() ?? "";
  return msg.length > 0 ? msg : fallback;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) {
    return true;
  }
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

/**
 * Streams a workspace chat turn from `POST /api/threads/:id/turn` using SSE
 * (`start`, `delta`, `done`, `error`), falling back cleanly to `ApiEnvelope`
 * JSON parsing for pre-stream errors (401/402/403/429/500).
 */
export async function streamWorkspaceTurn(
  threadId: string,
  payload: Readonly<{
    readonly message: string;
    readonly model: string;
    readonly contextLength: number;
    readonly activeNodeContext: string;
  }>,
  handlers: StreamTurnHandlers,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<StreamTurnResult> {
  const isAborted = (): boolean => signal?.aborted === true;

  if (isAborted()) {
    return {
      kind: "aborted",
      requestId: null,
    };
  }

  const headers = new Headers({
    "Content-Type": "application/json",
    Accept: "text/event-stream",
  });
  if (typeof document !== "undefined") {
    const csrf = readCookie("__Host-csrf");
    if (csrf.length > 0) {
      headers.set("X-CSRF-Token", csrf);
    }
  }
  if (typeof window !== "undefined") {
    const sessionKey = getSessionByokKey();
    if (sessionKey.length > 0) {
      headers.set("X-Sarvam-Key", sessionKey);
    }
  }

  let response: Response;
  try {
    const init: RequestInit = {
      method: "POST",
      headers,
      body: JSON.stringify({ ...payload, stream: true }),
      ...(signal !== undefined ? { signal } : {}),
    };
    response = await fetchImpl(`/api/threads/${encodeURIComponent(threadId)}/turn`, init);
  } catch (err: unknown) {
    if (isAbortError(err, signal)) {
      return {
        kind: "aborted",
        requestId: null,
      };
    }
    throw err;
  }

  if (isAborted()) {
    return {
      kind: "aborted",
      requestId: response.headers.get("X-Request-Id"),
    };
  }

  const contentType = (response.headers.get("Content-Type") ?? "").toLowerCase();
  if (!contentType.includes("text/event-stream")) {
    let envelope: ApiEnvelope<TurnResponseData> | null = null;
    try {
      const raw: unknown = await response.json();
      envelope = parseApiEnvelope(raw, parseTurnResponse);
    } catch (err: unknown) {
      if (isAbortError(err, signal)) {
        return {
          kind: "aborted",
          requestId: response.headers.get("X-Request-Id"),
        };
      }
      envelope = null;
    }
    if (isAborted()) {
      return {
        kind: "aborted",
        requestId: envelope?.requestId ?? response.headers.get("X-Request-Id"),
      };
    }
    if (response.ok && envelope?.success === true && envelope.data !== null) {
      handlers.onDelta(envelope.data.assistantMessage.contentText);
      return {
        kind: "completed",
        requestId: envelope.requestId,
        data: envelope.data,
      };
    }
    return {
      kind: "error",
      status: response.status,
      requestId: envelope?.requestId ?? response.headers.get("X-Request-Id"),
      message: extractFallbackError(envelope, "Turn failed. Please try again."),
    };
  }

  const stream = response.body;
  if (stream === null) {
    return {
      kind: "error",
      status: response.status,
      requestId: response.headers.get("X-Request-Id"),
      message: "Empty stream response from server.",
    };
  }

  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let requestId: string | null = response.headers.get("X-Request-Id");
  let completedData: TurnResponseData | null = null;
  let streamError: StreamTurnResult | null = null;

  const handleEvent = (rawBlock: string): void => {
    if (isAborted()) {
      return;
    }
    const evt = parseSseEventBlock(rawBlock);
    if (evt === null) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(evt.data) as unknown;
    } catch {
      return;
    }
    if (evt.event === "start") {
      const start = parseStartPayload(parsed);
      if (start !== null) {
        requestId = start.requestId;
        handlers.onStart?.(start);
      }
      return;
    }
    if (evt.event === "delta") {
      const rec = parseRecord(parsed);
      const text = parseString(rec?.["text"]);
      if (text !== null && text.length > 0) {
        handlers.onDelta(text);
      }
      return;
    }
    if (evt.event === "done") {
      const doneData = parseTurnResponse(parsed);
      const doneReqId = parseDoneRequestId(parsed);
      if (doneReqId !== null) {
        requestId = doneReqId;
      }
      if (doneData !== null) {
        completedData = doneData;
      } else {
        streamError = {
          kind: "error",
          status: 502,
          requestId,
          message: "Malformed final turn payload.",
        };
      }
      return;
    }
    if (evt.event === "error") {
      const err = parseErrorPayload(parsed);
      streamError = {
        kind: "error",
        status: 502,
        requestId: err?.requestId ?? requestId,
        message: err?.message ?? "Could not generate a response.",
      };
    }
  };

  const onAbort = (): void => {
    void reader.cancel().catch(() => {});
  };
  if (signal !== undefined) {
    if (isAborted()) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  try {
    for (;;) {
      if (isAborted()) {
        return { kind: "aborted", requestId };
      }
      const { done, value } = await reader.read();
      if (isAborted()) {
        return { kind: "aborted", requestId };
      }
      if (done) {
        break;
      }
      if (value === undefined || value.byteLength === 0) {
        continue;
      }
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let sepIdx = buffer.indexOf("\n\n");
      while (sepIdx !== -1) {
        const block = buffer.slice(0, sepIdx);
        buffer = buffer.slice(sepIdx + 2);
        handleEvent(block);
        if (isAborted()) {
          return { kind: "aborted", requestId };
        }
        sepIdx = buffer.indexOf("\n\n");
      }
    }
    if (isAborted()) {
      return { kind: "aborted", requestId };
    }
    buffer += decoder.decode().replace(/\r\n/g, "\n");
    if (buffer.trim().length > 0) {
      for (const tailBlock of buffer.split("\n\n")) {
        if (isAborted()) {
          return { kind: "aborted", requestId };
        }
        if (tailBlock.trim().length > 0) {
          handleEvent(tailBlock);
        }
      }
    }
  } catch (err: unknown) {
    if (isAbortError(err, signal)) {
      return { kind: "aborted", requestId };
    }
    throw err;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }

  if (isAborted()) {
    return { kind: "aborted", requestId };
  }
  if (streamError !== null) {
    return streamError;
  }
  if (completedData !== null) {
    return {
      kind: "completed",
      requestId,
      data: completedData,
    };
  }
  return {
    kind: "error",
    status: 502,
    requestId,
    message: "Stream closed before the response completed.",
  };
}
