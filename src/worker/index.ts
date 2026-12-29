import { Hono } from "hono/tiny";
import {
  errorEnvelope,
  okEnvelope,
  resolveRequestId,
} from "../shared/api-envelope.js";
import { parseRecord, parseString } from "../shared/runtime-guards.js";
import { DisabledArchiveSink, PostgresHttpSink } from "./archive/archive-sink.js";
import { applyCorsHeaders, handleCorsPreflight } from "./cors.js";
import { decryptWithAad } from "./crypto.js";
import { readBatchRows } from "./d1-rows.js";
import type { AppEnv } from "./env.js";
import {
  applySecurityHeaders,
  buildCspHeader,
  getResponseCode,
  jsonResponse,
  type AppContext,
  type AppVariables,
} from "./http-utils.js";
import { redactObject } from "./security.js";
import {
  expireExportedRepos,
  expireTransientRecords,
  flushAgedSyncedRows,
  syncWalBatch,
} from "./maintenance.js";
import { registerAdminRoutes } from "./routes/admin.js";
import { registerAuthRoutes } from "./routes/auth-routes.js";
import { registerWorkspaceRoutes } from "./routes/workspace.js";
import {
  buildGetAppSettingsStatement,
  getAppSettings,
  parseAppSettingRow,
  parseAppSettingsRows,
} from "./settings-store.js";

export { buildCspHeader };

export const VALID_SPA_ROUTES: ReadonlySet<string> = new Set([
  "/",
  "/workspace",
  "/diff",
  "/settings",
  "/admin",
  "/privacy",
  "/terms",
]);

const NOT_FOUND_HTML = [
  "<!doctype html>",
  '<html lang="en">',
  "<head>",
  '<meta charset="UTF-8" />',
  '<meta name="viewport" content="width=device-width, initial-scale=1.0" />',
  '<meta name="robots" content="noindex, nofollow" />',
  "<title>Page Not Found - PrismOar</title>",
  "</head>",
  "<body>",
  "<main>",
  "<h1>404 - Page Not Found</h1>",
  '<p>The requested page does not exist. Return to <a href="/">PrismOar</a>.</p>',
  "</main>",
  "</body>",
  "</html>",
].join("");

/**
 * Returns the canonical non-trailing-slash path for non-root, non-API/auth
 * trailing-slash requests, or null when no redirect should occur.
 * Leading duplicate slashes are collapsed to prevent protocol-relative redirects.
 */
export function normalizeTrailingSlashPath(pathname: string): string | null {
  if (
    pathname.length <= 1 ||
    !pathname.endsWith("/") ||
    pathname.startsWith("/api/") ||
    pathname.startsWith("/auth/")
  ) {
    return null;
  }
  const trimmed = pathname.replace(/^\/+/, "").replace(/\/+$/, "");
  return trimmed.length === 0 ? "/" : `/${trimmed}`;
}

interface HealthPayload {
  readonly status: "ok";
}

export function extractResponseCode(response: Response): Promise<string> {
  const contentType = response.headers.get("Content-Type") ?? "";
  if (!contentType.includes("application/json")) {
    return Promise.resolve(response.ok ? "OK" : `HTTP_${response.status}`);
  }
  return response
    .clone()
    .json()
    .then((raw: unknown) => {
      if (typeof raw === "object" && raw !== null && "responseCode" in raw) {
        const code = (raw as { responseCode?: unknown }).responseCode;
        if (typeof code === "string" && code.length > 0) {
          return code;
        }
      }
      return response.ok ? "OK" : `HTTP_${response.status}`;
    })
    .catch(() => (response.ok ? "OK" : `HTTP_${response.status}`));
}

/**
 * Persists a redacted request diagnostic record into D1 request_logs.
 */
export async function writeRequestLog(
  db: D1Database,
  entry: {
    readonly requestId: string;
    readonly route: string;
    readonly method: string;
    readonly userId: string | null;
    readonly actualRole: string | null;
    readonly effectiveRole: string | null;
    readonly statusCode: number;
    readonly responseCode: string;
    readonly latencyMs: number;
    readonly debugInfo: Record<string, unknown> | undefined;
    readonly createdAt: number;
  },
): Promise<void> {
  const safeDebugJson =
    entry.debugInfo !== undefined ? JSON.stringify(redactObject(entry.debugInfo)).slice(0, 4096) : null;
  await db
    .prepare(
      `INSERT OR IGNORE INTO request_logs
       (request_id, trace_id, route, method, user_id, actual_role, effective_role,
        status_code, response_code, latency_ms, debug_json, created_at)
       VALUES (?1, NULL, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
    )
    .bind(
      entry.requestId,
      entry.route.slice(0, 200),
      entry.method.slice(0, 16),
      entry.userId,
      entry.actualRole,
      entry.effectiveRole,
      entry.statusCode,
      entry.responseCode.slice(0, 64),
      Math.max(0, Math.round(entry.latencyMs)),
      safeDebugJson,
      entry.createdAt,
    )
    .run();
}

function createApp(): Hono<{ Bindings: AppEnv; Variables: AppVariables }> {
  const app = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

  app.use("*", async (c: AppContext, next: () => Promise<void>) => {
    const startedAt = Date.now();
    const requestId = resolveRequestId(c.req.header("X-Request-Id") ?? null);
    c.set("requestId", requestId);
    const origin = c.req.header("Origin") ?? null;

    if (c.req.method.toUpperCase() === "OPTIONS") {
      return handleCorsPreflight(requestId, origin, c.env);
    }

    const reqMethod = c.req.method.toUpperCase();
    if (reqMethod === "GET" || reqMethod === "HEAD") {
      const normalizedPath = normalizeTrailingSlashPath(c.req.path);
      if (normalizedPath !== null) {
        const parsedUrl = new URL(c.req.url);
        const location = `${normalizedPath}${parsedUrl.search}`;
        const redirectRes = new Response(null, {
          status: 301,
          headers: { Location: location },
        });
        applySecurityHeaders(redirectRes.headers, requestId);
        applyCorsHeaders(redirectRes.headers, origin, c.env);
        return redirectRes;
      }
    }

    await next();
    applySecurityHeaders(c.res.headers, requestId);
    applyCorsHeaders(c.res.headers, origin, c.env);

    const path = c.req.path;
    const shouldLog =
      c.env.DB !== undefined &&
      path !== "/api/health" &&
      (path.startsWith("/api/") || path.startsWith("/auth/")) &&
      (c.req.method.toUpperCase() !== "GET" || c.res.status >= 400 || c.get("debugInfo") !== undefined);

    if (shouldLog && c.env.DB !== undefined) {
      let executionCtx: { waitUntil(promise: Promise<unknown>): void } | undefined;
      try {
        executionCtx = c.executionCtx;
      } catch {
        executionCtx = undefined;
      }
      if (executionCtx !== undefined) {
        const db = c.env.DB;
        const statusCode = c.res.status;
        const route = path;
        const method = c.req.method.toUpperCase();
        const userId = c.get("userId") ?? null;
        const actualRole = c.get("actualRole") ?? null;
        const effectiveRole = c.get("effectiveRole") ?? null;
        const debugInfo = c.get("debugInfo");
        const explicitCode = c.get("responseCode") ?? getResponseCode(c.res);
        const resClone = explicitCode !== undefined ? null : c.res;
        const latencyMs = Date.now() - startedAt;
        const createdAt = startedAt;
        executionCtx.waitUntil(
          (async (): Promise<void> => {
            try {
              const responseCode =
                explicitCode ??
                (resClone !== null ? await extractResponseCode(resClone) : statusCode < 400 ? "OK" : `HTTP_${statusCode}`);
              await writeRequestLog(db, {
                requestId,
                route,
                method,
                userId,
                actualRole,
                effectiveRole,
                statusCode,
                responseCode,
                latencyMs,
                debugInfo,
                createdAt,
              });
            } catch {
              // Never fail a user response due to diagnostic logging.
            }
          })(),
        );
      }
    }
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

  app.notFound(async (c: AppContext) => {
    const requestId = c.get("requestId") ?? resolveRequestId(null);
    const path = c.req.path;

    if (path.startsWith("/api/") || path.startsWith("/auth/")) {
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
    }

    const method = c.req.method.toUpperCase();
    if (
      (method === "GET" || method === "HEAD") &&
      VALID_SPA_ROUTES.has(path) &&
      c.env.ASSETS !== undefined
    ) {
      const indexUrl = new URL("/", c.req.url);
      const assetResponse = await c.env.ASSETS.fetch(
        new Request(indexUrl, {
          method,
          headers: c.req.raw.headers,
        }),
      );
      return new Response(method === "HEAD" ? null : assetResponse.body, {
        status: assetResponse.status,
        statusText: assetResponse.statusText,
        headers: new Headers(assetResponse.headers),
      });
    }

    return new Response(method === "HEAD" ? null : NOT_FOUND_HTML, {
      status: 404,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "X-Robots-Tag": "noindex",
      },
    });
  });

  app.onError((_err: Error, c: AppContext) => {
    const requestId = c.get("requestId") ?? resolveRequestId(null);
    const res = jsonResponse<null>(
      requestId,
      errorEnvelope({
        requestId,
        statusCode: 500,
        responseCode: "INTERNAL_ERROR",
        message: "Internal server error.",
        retryable: true,
      }),
    );
    applySecurityHeaders(res.headers, requestId);
    return res;
  });

  return app;
}

const app = createApp();

interface EncryptedSecretRow {
  readonly ciphertext: string;
  readonly iv: string;
}

function parseEncryptedSecretRow(value: unknown): EncryptedSecretRow | null {
  const rec = parseRecord(value);
  if (rec === null) {
    return null;
  }
  const ciphertext = parseString(rec["ciphertext"]);
  const iv = parseString(rec["iv"]);
  if (ciphertext === null || iv === null) {
    return null;
  }
  return { ciphertext, iv };
}

async function resolvePostgresSyncAuthToken(
  secretRow: EncryptedSecretRow | null,
  env: AppEnv,
): Promise<string | undefined> {
  if (
    secretRow !== null &&
    env.CREDENTIAL_ENCRYPTION_KEY !== undefined &&
    env.CREDENTIAL_ENCRYPTION_KEY.length > 0
  ) {
    try {
      const decrypted = (
        await decryptWithAad(secretRow, env.CREDENTIAL_ENCRYPTION_KEY, "postgres_sync.auth_token")
      ).trim();
      if (decrypted.length > 0) {
        return decrypted;
      }
    } catch {
      // Fall back cleanly to environment binding without exposing secret details.
    }
  }
  const envToken = env.POSTGRES_SYNC_AUTH_TOKEN?.trim() ?? "";
  return envToken.length > 0 ? envToken : undefined;
}

/**
 * Worker entry point exposing HTTP handling and Cron maintenance.
 *
 * Example:
 * ```ts
 * const res = await worker.fetch(new Request("https://example.com/api/health"));
 * ```
 */
const worker = {
  async fetch(request: Request, env?: AppEnv, ctx?: ExecutionContext): Promise<Response> {
    const method = request.method.toUpperCase();
    if (method === "TRACE" || method === "TRACK" || method === "CONNECT") {
      const requestId = resolveRequestId(request.headers.get("X-Request-Id"));
      const res = jsonResponse<null>(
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
      applySecurityHeaders(res.headers, requestId);
      return res;
    }
    return app.fetch(request, env ?? {}, ctx);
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
      if (controller.cron === "0 * * * *") {
        const settings = await getAppSettings(db, [
          "postgres_sync.mode",
          "postgres_sync.flush_after_days",
        ]);
        const mode = settings.get("postgres_sync.mode");
        const flushDaysRaw = settings.get("postgres_sync.flush_after_days");
        const flushDays = typeof flushDaysRaw === "number" ? flushDaysRaw : 30;
        const resolvedSyncMode = typeof mode === "string" ? mode : "disabled";
        await Promise.all([
          flushAgedSyncedRows(db, flushDays, nowMs, resolvedSyncMode),
          expireExportedRepos(db, 20, nowMs),
        ]);
        return;
      }

      const hasEncryptionKey =
        env.CREDENTIAL_ENCRYPTION_KEY !== undefined && env.CREDENTIAL_ENCRYPTION_KEY.length > 0;
      let settings: ReadonlyMap<string, unknown>;
      let secretRow: EncryptedSecretRow | null = null;
      if (hasEncryptionKey) {
        const [settingsRes, secretRes] = await db.batch([
          buildGetAppSettingsStatement(db, [
            "postgres_sync.mode",
            "postgres_sync.http_endpoint",
          ]),
          db
            .prepare(`SELECT ciphertext, iv FROM encrypted_secrets WHERE key = ?1 LIMIT 1`)
            .bind("postgres_sync.auth_token"),
        ]);
        settings = parseAppSettingsRows(readBatchRows(settingsRes, parseAppSettingRow));
        secretRow = readBatchRows(secretRes, parseEncryptedSecretRow)[0] ?? null;
      } else {
        settings = await getAppSettings(db, [
          "postgres_sync.mode",
          "postgres_sync.http_endpoint",
        ]);
      }

      const mode = settings.get("postgres_sync.mode");
      const endpointRaw = settings.get("postgres_sync.http_endpoint");
      const authToken =
        mode === "http" ? await resolvePostgresSyncAuthToken(secretRow, env) : undefined;
      const sink =
        mode === "http"
          ? new PostgresHttpSink({
              endpointUrl: typeof endpointRaw === "string" ? endpointRaw.trim() : "",
              authToken,
            })
          : new DisabledArchiveSink();

      await expireTransientRecords(db, nowMs);
      if (mode === "http") {
        await syncWalBatch(db, sink, 50, nowMs);
      }
    };
    ctx.waitUntil(runTask());
  },
};

export default worker;
