import { Hono } from "hono";
import {
  errorEnvelope,
  okEnvelope,
  resolveRequestId,
} from "../shared/api-envelope.js";
import { DisabledArchiveSink, PostgresHttpSink } from "./archive/archive-sink.js";
import { applyCorsHeaders, handleCorsPreflight } from "./cors.js";
import type { AppEnv } from "./env.js";
import {
  applySecurityHeaders,
  buildCspHeader,
  jsonResponse,
  type AppContext,
  type AppVariables,
} from "./http-utils.js";
import {
  expireExportedRepos,
  expireTransientRecords,
  flushAgedSyncedRows,
  syncWalBatch,
} from "./maintenance.js";
import { registerAdminRoutes } from "./routes/admin.js";
import { registerAuthRoutes } from "./routes/auth-routes.js";
import { registerWorkspaceRoutes } from "./routes/workspace.js";
import { getAppSetting } from "./settings-store.js";

export { buildCspHeader };

interface HealthPayload {
  readonly status: "ok";
}

function createApp(): Hono<{ Bindings: AppEnv; Variables: AppVariables }> {
  const app = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

  app.use("*", async (c: AppContext, next: () => Promise<void>) => {
    const requestId = resolveRequestId(c.req.header("X-Request-Id") ?? null);
    c.set("requestId", requestId);
    const origin = c.req.header("Origin") ?? null;

    if (c.req.method.toUpperCase() === "OPTIONS") {
      return handleCorsPreflight(requestId, origin, c.env);
    }

    await next();
    applySecurityHeaders(c.res.headers, requestId);
    applyCorsHeaders(c.res.headers, origin, c.env);
  });

  app.all("/api/health", (c: AppContext) => {
    const requestId = c.get("requestId");
    const method = c.req.method.toUpperCase();

    if (method === "GET") {
      return jsonResponse<HealthPayload>(
        requestId,
        okEnvelope<HealthPayload>({
          requestId,
          data: { status: "ok" },
          message: "Service healthy.",
        }),
      );
    }

    if (method === "HEAD") {
      const headers = new Headers({
        "Content-Type": "application/json; charset=utf-8",
      });
      applySecurityHeaders(headers, requestId);
      return new Response(null, { status: 200, headers });
    }

    return jsonResponse<null>(
      requestId,
      errorEnvelope({
        requestId,
        statusCode: 405,
        responseCode: "METHOD_NOT_ALLOWED",
        message: "Method not allowed.",
        retryable: false,
        details: { method },
      }),
      { Allow: "GET, HEAD" },
    );
  });

  registerAuthRoutes(app);
  registerWorkspaceRoutes(app);
  registerAdminRoutes(app);

  app.notFound((c: AppContext) => {
    const requestId = c.get("requestId") ?? resolveRequestId(null);
    return jsonResponse<null>(
      requestId,
      errorEnvelope({
        requestId,
        statusCode: 404,
        responseCode: "NOT_FOUND",
        message: "Route not found.",
        retryable: false,
      }),
    );
  });

  app.onError((_err: Error, c: AppContext) => {
    const requestId = c.get("requestId") ?? resolveRequestId(null);
    return jsonResponse<null>(
      requestId,
      errorEnvelope({
        requestId,
        statusCode: 500,
        responseCode: "INTERNAL_ERROR",
        message: "Internal server error.",
        retryable: true,
      }),
    );
  });

  return app;
}

const app = createApp();

/**
 * Worker entry point exposing HTTP handling and Cron maintenance.
 *
 * Example:
 * ```ts
 * const res = await worker.fetch(new Request("https://example.com/api/health"));
 * ```
 */
const worker = {
  async fetch(request: Request, env?: AppEnv): Promise<Response> {
    const method = request.method.toUpperCase();
    const requestId = resolveRequestId(request.headers.get("X-Request-Id"));
    if (method === "TRACE" || method === "TRACK" || method === "CONNECT") {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 405,
          responseCode: "METHOD_NOT_ALLOWED",
          message: "Method not allowed.",
          retryable: false,
          details: { method },
        }),
        { Allow: "GET, HEAD" },
      );
    }
    return app.fetch(request, env ?? {});
  },

  async scheduled(
    controller: ScheduledController,
    env: AppEnv,
    ctx: ExecutionContext,
  ): Promise<void> {
    if (env.DB === undefined) {
      return;
    }
    const db = env.DB;
    const nowMs = Date.now();
    const runTask = async (): Promise<void> => {
      const mode = await getAppSetting(db, "postgres_sync.mode");
      const endpointRaw = await getAppSetting(db, "postgres_sync.http_endpoint");
      const sink =
        mode === "http" && typeof endpointRaw === "string" && endpointRaw.length > 0
          ? new PostgresHttpSink({ endpointUrl: endpointRaw })
          : new DisabledArchiveSink();

      await expireTransientRecords(db, nowMs);
      if (mode === "http") {
        await syncWalBatch(db, sink, 50, nowMs);
      }

      if (controller.cron === "0 * * * *") {
        const flushDaysRaw = await getAppSetting(db, "postgres_sync.flush_after_days");
        const flushDays = typeof flushDaysRaw === "number" ? flushDaysRaw : 30;
        await flushAgedSyncedRows(db, flushDays, nowMs);
        await expireExportedRepos(db, 20, nowMs);
      }
    };
    ctx.waitUntil(runTask());
  },
};

export default worker;
