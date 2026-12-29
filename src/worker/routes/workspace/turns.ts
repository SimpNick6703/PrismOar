import type { Hono } from "hono";
import { errorEnvelope, okEnvelope, type ApiEnvelope } from "../../../shared/api-envelope.js";
import type { AppEnv } from "../../env.js";
import {
  jsonResponse,
  readBoundedText,
  requireCsrf,
  requireSession,
  type AppContext,
  type AppVariables,
} from "../../http-utils.js";
import { createChatCompletion, streamChatCompletion } from "../../providers/ai/openai-compat.js";
import { parseJsonRecord, runWithOptionalIdempotency } from "./workspace-helpers.js";
import { executePreparedTurn, persistStreamFailureLog } from "./turn-pipeline.js";
import { prepareTurnExecution } from "./turn-prepare.js";

const SSE_ENCODER = new TextEncoder();

/**
 * Registers the workspace POST /api/threads/:id/turn route.
 */
export function registerWorkspaceTurnRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: AppVariables }>,
): void {
  app.post("/api/threads/:id/turn", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    const threadId = c.req.param("id") ?? "";
    const bounded = await readBoundedText(c, 128 * 1024);
    if (!bounded.ok) {
      return bounded.response;
    }
    const rawText = bounded.text;
    const body = parseJsonRecord(rawText);
    const hasIdempotencyKey = (c.req.header("Idempotency-Key") ?? "").trim().length > 0;
    const wantsStream =
      !hasIdempotencyKey &&
      ((c.req.header("Accept") ?? "").includes("text/event-stream") || body?.["stream"] === true);

    if (wantsStream) {
      const prep = await prepareTurnExecution({
        c,
        db: auth.db,
        requestId,
        userId: auth.session.userId,
        threadId,
        body,
        reservationStage: "turn_stream_reservation",
      });
      if (!prep.ok) {
        return jsonResponse(requestId, prep.envelope);
      }

      const streamAbort = new AbortController();
      let streamClosed = false;
      let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
      const abortStream = (): void => {
        if (!streamAbort.signal.aborted) {
          streamAbort.abort();
        }
      };

      const reqSignal = c.req.raw.signal;
      if (reqSignal.aborted) {
        abortStream();
      } else {
        reqSignal.addEventListener("abort", abortStream, { once: true });
      }

      const readable = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
        },
        cancel() {
          streamClosed = true;
          streamController = null;
          abortStream();
        },
      });

      const emit = (event: string, data: unknown): void => {
        if (streamClosed || streamAbort.signal.aborted || streamController === null) {
          return;
        }
        try {
          streamController.enqueue(
            SSE_ENCODER.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
          );
        } catch {
          streamClosed = true;
          streamController = null;
          abortStream();
        }
      };
      const closeStream = (): void => {
        if (streamClosed) {
          return;
        }
        streamClosed = true;
        const controller = streamController;
        streamController = null;
        if (controller === null) {
          return;
        }
        try {
          controller.close();
        } catch {
          // Ignore close errors if client already disconnected.
        }
      };

      const runStream = async (): Promise<void> => {
        try {
          await executePreparedTurn(prep.prepared, {
            mode: "stream",
            signal: streamAbort.signal,
            onStart: (startPayload) => {
              emit("start", startPayload);
            },
            runCompletion: (config, input) =>
              streamChatCompletion(config, input, (deltaText) => {
                emit("delta", { text: deltaText });
              }),
            onComplete: (payload) => {
              emit("done", {
                requestId,
                threadId: payload.threadId,
                title: payload.title,
                titleSource: payload.titleSource,
                userMessageId: payload.userMessageId,
                assistantMessage: payload.assistantMessage,
                model: payload.model,
                finishReason: payload.finishReason,
                usage: payload.streamUsage,
                credentialSource: payload.credentialSource,
                decision: payload.decision,
              });
            },
            onError: async (errorMessage) => {
              emit("error", {
                requestId,
                responseCode: "TURN_UPSTREAM_FAILED",
                message: errorMessage ?? "Could not generate a response.",
                retryable: true,
              });
              await persistStreamFailureLog(auth.db, {
                c,
                requestId,
                startedAt: prep.prepared.now,
                statusCode: 502,
                responseCode: "TURN_UPSTREAM_FAILED",
              });
            },
          });
        } finally {
          reqSignal.removeEventListener("abort", abortStream);
          closeStream();
        }
      };

      const streamTask = runStream();
      try {
        c.executionCtx.waitUntil(streamTask);
      } catch {
        void streamTask;
      }

      return new Response(readable, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Accel-Buffering": "no",
          "X-Content-Type-Options": "nosniff",
          "X-Request-Id": requestId,
        },
      });
    }

    return runWithOptionalIdempotency(
      c,
      auth.db,
      auth.session.userId,
      `thread.turn:${threadId}`,
      rawText,
      async (): Promise<ApiEnvelope<unknown>> => {
        const prep = await prepareTurnExecution({
          c,
          db: auth.db,
          requestId,
          userId: auth.session.userId,
          threadId,
          body,
          reservationStage: "turn_upstream",
        });
        if (!prep.ok) {
          return prep.envelope;
        }

        return executePreparedTurn<ApiEnvelope<unknown>>(prep.prepared, {
          mode: "json",
          runCompletion: createChatCompletion,
          onComplete: (payload) =>
            okEnvelope({
              requestId,
              data: {
                threadId: payload.threadId,
                title: payload.title,
                titleSource: payload.titleSource,
                userMessageId: payload.userMessageId,
                assistantMessage: payload.assistantMessage,
                model: payload.model,
                finishReason: payload.finishReason,
                usage: payload.usage,
                credentialSource: payload.credentialSource,
                decision: payload.decision,
              },
              message: "Turn completed.",
            }),
          onError: (errorMessage) =>
            errorEnvelope({
              requestId,
              statusCode: 502,
              responseCode: "TURN_UPSTREAM_FAILED",
              message: errorMessage ?? "Could not generate a response.",
              retryable: true,
            }),
        });
      },
    );
  });
}
