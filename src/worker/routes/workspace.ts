import type { Hono } from "hono";
import { errorEnvelope, okEnvelope, type ApiEnvelope } from "../../shared/api-envelope.js";
import { writeAuditLog, queryAuditLogs } from "../audit.js";
import {
  COMPACTION_PRECHECK_SQL,
  estimateTokens,
  runCompactionIfNeeded,
  searchTranscriptFts,
  shouldCompactOnPromptSend,
} from "../compaction.js";
import { evaluateCreditPolicy } from "../credits.js";
import { decryptWithAad, encryptWithAad, sha256Hex } from "../crypto.js";
import type { AppEnv } from "../env.js";
import {
  canExportGit,
  computeCanonicalExportHash,
  validateExportFiles,
  type ExportFileEntry,
} from "../git-export-guard.js";
import {
  jsonResponse,
  readBoundedJson,
  readBoundedText,
  requireCsrf,
  requireSession,
  type AppContext,
  type AppVariables,
} from "../http-utils.js";
import { D1IdempotencyStore, withIdempotency } from "../idempotency.js";
import {
  buildActivePromptsStatement,
  parsePromptRows,
  renderPromptTemplate,
  type ActivePromptRow,
} from "../prompts.js";
import {
  createChatCompletion,
  fetchModels,
  filterChatModels,
  type ModelMetadata,
} from "../providers/ai/openai-compat.js";
import { moderateInput } from "../providers/moderation/openai-moderation.js";
import {
  getAppSetting,
  getCreditPolicy,
  maskSecretHint,
  parseCreditPolicyRows,
  type AppSettingRow,
} from "../settings-store.js";
import {
  DEFAULT_TITLE_PROMPT_MD,
  generateThreadTitle,
  sanitizeManualTitle,
} from "../titles.js";

const THIRTY_DAYS_MS = 30 * 86_400_000;
const FIFTEEN_DAYS_MS = 15 * 86_400_000;
const TWENTY_FOUR_HOURS_MS = 86_400_000;
const MODELS_CACHE_TTL_MS = 300_000;
const MODELS_CACHE_MAX_ENTRIES = 64;
const IMPORT_INSERT_CHUNK_SIZE = 16;
const VALID_MODES = new Set<string>(["diagnose", "guided_chat", "quest"]);
const VALID_PLAN_TIERS = new Set<string>(["payg", "pro", "growth", "business", "custom"]);

interface ModelsCacheEntry {
  readonly models: readonly ModelMetadata[];
  readonly expiresAt: number;
}

const modelsCatalogCache = new Map<string, ModelsCacheEntry>();

/**
 * Clears the isolate-level /api/models catalog cache (used by unit tests).
 */
export function clearModelsCatalogCache(): void {
  modelsCatalogCache.clear();
}

export interface NormalizedImportMessage {
  readonly id: string;
  readonly threadId: string;
  readonly role: "user" | "assistant";
  readonly contentText: string;
  readonly tokenEstimate: number;
  readonly createdAt: number;
}

/**
 * Builds chunked multi-row INSERT INTO messages statements staying within the 100-parameter D1 limit.
 */
export function buildChunkedMessageInsertStatements(
  db: D1Database,
  messages: readonly NormalizedImportMessage[],
  chunkSize = IMPORT_INSERT_CHUNK_SIZE,
): D1PreparedStatement[] {
  const safeChunkSize = Math.max(1, Math.min(IMPORT_INSERT_CHUNK_SIZE, Math.floor(chunkSize)));
  const stmts: D1PreparedStatement[] = [];
  for (let start = 0; start < messages.length; start += safeChunkSize) {
    const chunk = messages.slice(start, start + safeChunkSize);
    const placeholders: string[] = [];
    const params: Array<string | number> = [];
    chunk.forEach((msg, rowIdx) => {
      const base = rowIdx * 6;
      placeholders.push(
        `(?${base + 1}, ?${base + 2}, ?${base + 3}, ?${base + 4}, ?${base + 5}, ?${base + 6})`,
      );
      params.push(msg.id, msg.threadId, msg.role, msg.contentText, msg.tokenEstimate, msg.createdAt);
    });
    stmts.push(
      db
        .prepare(
          `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
           VALUES ${placeholders.join(", ")}`,
        )
        .bind(...params),
    );
  }
  return stmts;
}

async function fetchModelsCached(
  creds: ResolvedAiCreds,
  nowMs: number,
): Promise<readonly ModelMetadata[]> {
  const cacheKey = await sha256Hex(`${creds.source}:${creds.baseUrl}:${creds.apiKey}`);
  const existing = modelsCatalogCache.get(cacheKey);
  if (existing !== undefined) {
    if (existing.expiresAt > nowMs) {
      return existing.models;
    }
    modelsCatalogCache.delete(cacheKey);
  }

  const fetched = await fetchModels({ baseUrl: creds.baseUrl, apiKey: creds.apiKey });

  for (const [key, entry] of modelsCatalogCache.entries()) {
    if (entry.expiresAt <= nowMs) {
      modelsCatalogCache.delete(key);
    }
  }
  while (modelsCatalogCache.size >= MODELS_CACHE_MAX_ENTRIES) {
    const oldestKey = modelsCatalogCache.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    modelsCatalogCache.delete(oldestKey);
  }
  modelsCatalogCache.set(cacheKey, {
    models: fetched,
    expiresAt: nowMs + MODELS_CACHE_TTL_MS,
  });
  return fetched;
}

interface ResolvedAiCreds {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly source: "hosted" | "byok_saved" | "byok_session";
  readonly preferredModel: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function utcDateKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function parseJsonRecord(rawText: string): Record<string, unknown> | null {
  if (rawText.trim().length === 0) {
    return null;
  }
  try {
    return asRecord(JSON.parse(rawText));
  } catch {
    return null;
  }
}

async function runWithOptionalIdempotency<TData>(
  c: AppContext,
  db: D1Database,
  userId: string,
  scope: string,
  payloadJson: string,
  handler: () => Promise<ApiEnvelope<TData>>,
): Promise<Response> {
  const rawKey = (c.req.header("Idempotency-Key") ?? "").trim();
  if (rawKey.length === 0) {
    const envelope = await handler();
    return jsonResponse(envelope.requestId, envelope);
  }
  const store = new D1IdempotencyStore(db);
  const result = await withIdempotency(
    store,
    {
      scope,
      userId,
      key: rawKey,
      payloadJson,
    },
    handler,
  );
  return jsonResponse(result.envelope.requestId, result.envelope);
}

async function resolveAiCredentials(
  db: D1Database,
  env: AppEnv,
  userId: string,
  sessionApiKey: string | null,
  nowMs: number,
): Promise<ResolvedAiCreds | null> {
  const hostedBase = (env.HOSTED_AI_BASE_URL ?? "https://api.sarvam.ai/v2").trim();
  if (sessionApiKey !== null && sessionApiKey.length > 0) {
    return {
      baseUrl: hostedBase,
      apiKey: sessionApiKey,
      source: "byok_session",
      preferredModel: "sarvam-105b",
    };
  }
  if (env.CREDENTIAL_ENCRYPTION_KEY !== undefined && env.CREDENTIAL_ENCRYPTION_KEY.length > 0) {
    const saved = await db
      .prepare(
        `SELECT ciphertext, iv, preferred_model
         FROM byok_credentials
         WHERE user_id = ?1 AND expires_at > ?2`,
      )
      .bind(userId, nowMs)
      .first<{ ciphertext: string; iv: string; preferred_model: string | null }>();
    if (saved !== null) {
      try {
        const apiKey = await decryptWithAad(
          { ciphertext: saved.ciphertext, iv: saved.iv },
          env.CREDENTIAL_ENCRYPTION_KEY,
          userId,
        );
        return {
          baseUrl: hostedBase,
          apiKey,
          source: "byok_saved",
          preferredModel: saved.preferred_model ?? "sarvam-105b",
        };
      } catch {
        // Fall through to hosted key if decryption key rotated.
      }
    }
  }
  if (env.SARVAM_API_KEY !== undefined && env.SARVAM_API_KEY.length > 0) {
    return {
      baseUrl: hostedBase,
      apiKey: env.SARVAM_API_KEY,
      source: "hosted",
      preferredModel: "sarvam-105b",
    };
  }
  return null;
}

/**
 * Registers authenticated user workspace routes on the Worker Hono app.
 */
export function registerWorkspaceRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: AppVariables }>,
): void {
  app.get("/api/models", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const sessionKey = c.req.header("X-Sarvam-Key") ?? null;
    const now = Date.now();
    const creds = await resolveAiCredentials(auth.db, c.env, auth.session.userId, sessionKey, now);
    if (creds === null) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 503,
          responseCode: "AI_PROVIDER_UNCONFIGURED",
          message: "No hosted or BYOK API key is configured.",
          retryable: false,
        }),
      );
    }
    try {
      const includeProvisioned =
        creds.source !== "hosted" && c.req.query("includeProvisioned") === "true";
      const allModels = await fetchModelsCached(creds, now);
      const models = filterChatModels(allModels, includeProvisioned);
      return jsonResponse(
        requestId,
        okEnvelope({
          requestId,
          data: { source: creds.source, models },
          message: "Models loaded.",
        }),
      );
    } catch {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 502,
          responseCode: "MODELS_UPSTREAM_FAILED",
          message: "Failed to load models from upstream provider.",
          retryable: true,
        }),
      );
    }
  });

  app.get("/api/threads", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const limitParam = Number(c.req.query("limit") ?? "30");
    const safeLimit = Number.isFinite(limitParam) ? Math.max(1, Math.min(50, Math.floor(limitParam))) : 30;
    const rows = await auth.db
      .prepare(
        `SELECT id, title, title_source, mode, starter_id, last_activity_at, expires_at, created_at
         FROM threads
         WHERE user_id = ?1 AND expires_at > ?2
         ORDER BY last_activity_at DESC
         LIMIT ?3`,
      )
      .bind(auth.session.userId, Date.now(), safeLimit)
      .all<{
        id: string;
        title: string;
        title_source: string;
        mode: string;
        starter_id: string | null;
        last_activity_at: number;
        expires_at: number;
        created_at: number;
      }>();

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: (rows.results ?? []).map((r) => ({
          id: r.id,
          title: r.title,
          titleSource: r.title_source,
          mode: r.mode,
          starterId: r.starter_id,
          lastActivityAt: r.last_activity_at,
          expiresAt: r.expires_at,
          createdAt: r.created_at,
        })),
        message: "Threads loaded.",
      }),
    );
  });

  app.post("/api/threads", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    const bounded = await readBoundedText(c, 8 * 1024);
    if (!bounded.ok) {
      return bounded.response;
    }
    const rawText = bounded.text;
    const body = parseJsonRecord(rawText);
    return runWithOptionalIdempotency(
      c,
      auth.db,
      auth.session.userId,
      "thread.create",
      rawText,
      async (): Promise<ApiEnvelope<unknown>> => {
        const mode = asString(body?.["mode"]) || "guided_chat";
        if (!VALID_MODES.has(mode)) {
          return errorEnvelope({
            requestId,
            statusCode: 400,
            responseCode: "INVALID_MODE",
            message: "Mode must be diagnose, guided_chat, or quest.",
            retryable: false,
          });
        }
        const starterId = asString(body?.["starterId"]) || null;
        const id = `thr_${crypto.randomUUID()}`;
        const now = Date.now();
        const expiresAt = now + THIRTY_DAYS_MS;

        await auth.db
          .prepare(
            `INSERT INTO threads (id, user_id, title, title_source, mode, starter_id, last_activity_at, expires_at, created_at)
             VALUES (?1, ?2, 'New learning thread', 'pending', ?3, ?4, ?5, ?6, ?7)`,
          )
          .bind(id, auth.session.userId, mode, starterId, now, expiresAt, now)
          .run();

        return okEnvelope({
          requestId,
          statusCode: 201,
          data: { id, title: "New learning thread", titleSource: "pending", mode, starterId, lastActivityAt: now, expiresAt },
          message: "Thread created.",
        });
      },
    );
  });

  app.get("/api/threads/:id", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const threadId = c.req.param("id") ?? "";
    const thread = await auth.db
      .prepare(
        `SELECT id, title, title_source, mode, starter_id, graph_state_json, active_compaction_id, last_export_hash, last_activity_at, expires_at, created_at
         FROM threads WHERE id = ?1 AND user_id = ?2`,
      )
      .bind(threadId, auth.session.userId)
      .first<{
        id: string;
        title: string;
        title_source: string;
        mode: string;
        starter_id: string | null;
        graph_state_json: string | null;
        active_compaction_id: string | null;
        last_export_hash: string | null;
        last_activity_at: number;
        expires_at: number;
        created_at: number;
      }>();

    if (thread === null) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 404,
          responseCode: "THREAD_NOT_FOUND",
          message: "Thread not found.",
          retryable: false,
        }),
      );
    }

    const messagesRes = await auth.db
      .prepare(
        `SELECT id, role, content_text, token_estimate, compaction_id, created_at
         FROM messages WHERE thread_id = ?1 ORDER BY created_at ASC LIMIT 200`,
      )
      .bind(threadId)
      .all<{
        id: string;
        role: string;
        content_text: string;
        token_estimate: number;
        compaction_id: string | null;
        created_at: number;
      }>();

    const compaction =
      thread.active_compaction_id !== null
        ? await auth.db
            .prepare(`SELECT id, summary_markdown, covered_message_count, model_used, created_at FROM compactions WHERE id = ?1`)
            .bind(thread.active_compaction_id)
            .first<{
              id: string;
              summary_markdown: string;
              covered_message_count: number;
              model_used: string;
              created_at: number;
            }>()
        : null;

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: {
          thread: {
            id: thread.id,
            title: thread.title,
            titleSource: thread.title_source,
            mode: thread.mode,
            starterId: thread.starter_id,
            graphStateJson: thread.graph_state_json,
            lastExportHash: thread.last_export_hash,
            lastActivityAt: thread.last_activity_at,
            expiresAt: thread.expires_at,
            createdAt: thread.created_at,
          },
          compaction,
          messages: (messagesRes.results ?? []).map((m) => ({
            id: m.id,
            role: m.role,
            contentText: m.content_text,
            tokenEstimate: m.token_estimate,
            compactionId: m.compaction_id,
            createdAt: m.created_at,
          })),
        },
        message: "Thread loaded.",
      }),
    );
  });

  app.patch("/api/threads/:id", async (c: AppContext) => {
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
    const parsed = await readBoundedJson(c, 8 * 1024);
    if (!parsed.ok) {
      return parsed.response;
    }
    const body = asRecord(parsed.data);
    const title = sanitizeManualTitle(asString(body?.["title"]), 80);
    const now = Date.now();
    const res = await auth.db
      .prepare(
        `UPDATE threads
         SET title = CASE WHEN ?1 != '' THEN ?1 ELSE title END,
             title_source = CASE WHEN ?1 != '' THEN 'manual' ELSE title_source END,
             last_activity_at = ?2,
             expires_at = ?3
         WHERE id = ?4 AND user_id = ?5`,
      )
      .bind(title, now, now + THIRTY_DAYS_MS, threadId, auth.session.userId)
      .run();

    if ((res.meta.changes ?? 0) === 0) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 404,
          responseCode: "THREAD_NOT_FOUND",
          message: "Thread not found.",
          retryable: false,
        }),
      );
    }

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { id: threadId, updated: true },
        message: "Thread updated.",
      }),
    );
  });

  app.delete("/api/threads/:id", async (c: AppContext) => {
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
    const res = await auth.db
      .prepare(`DELETE FROM threads WHERE id = ?1 AND user_id = ?2`)
      .bind(threadId, auth.session.userId)
      .run();
    if ((res.meta.changes ?? 0) === 0) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 404,
          responseCode: "THREAD_NOT_FOUND",
          message: "Thread not found.",
          retryable: false,
        }),
      );
    }
    await writeAuditLog(auth.db, {
      scope: "user",
      actorUserId: auth.session.userId,
      actorRole: auth.session.effectiveRole,
      actorDisplay: auth.session.displayName,
      action: "thread.delete",
      resourceType: "thread",
      resourceId: threadId,
      summary: "Deleted learning thread.",
      requestId,
    });
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { id: threadId, deleted: true },
        message: "Thread deleted.",
      }),
    );
  });

  app.get("/api/threads/:id/transcript/search", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const threadId = c.req.param("id") ?? "";
    const owned = await auth.db
      .prepare(`SELECT id FROM threads WHERE id = ?1 AND user_id = ?2`)
      .bind(threadId, auth.session.userId)
      .first<{ id: string }>();
    if (owned === null) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 404,
          responseCode: "THREAD_NOT_FOUND",
          message: "Thread not found.",
          retryable: false,
        }),
      );
    }
    const q = c.req.query("q") ?? "";
    const hits = await searchTranscriptFts(auth.db, threadId, q, 15);
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: hits,
        message: "Transcript search completed.",
      }),
    );
  });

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
    const bounded = await readBoundedText(c, 64 * 1024);
    if (!bounded.ok) {
      return bounded.response;
    }
    const rawText = bounded.text;
    const body = parseJsonRecord(rawText);

    return runWithOptionalIdempotency(
      c,
      auth.db,
      auth.session.userId,
      `thread.turn:${threadId}`,
      rawText,
      async (): Promise<ApiEnvelope<unknown>> => {
        const now = Date.now();
        const usageDate = utcDateKey(now);
        const sessionKey = c.req.header("X-Sarvam-Key") ?? null;
        const hasSessionKey = sessionKey !== null && sessionKey.length > 0;
        const hasEncryptionKey =
          c.env.CREDENTIAL_ENCRYPTION_KEY !== undefined && c.env.CREDENTIAL_ENCRYPTION_KEY.length > 0;

        // Wave 1: Batch all read-only pre-moderation lookups in a single D1 round-trip.
        const preReadStmts: D1PreparedStatement[] = [
          auth.db
            .prepare(
              `SELECT t.id, t.title, t.title_source, t.mode, t.active_compaction_id,
                      c.summary_markdown AS active_compaction_summary
               FROM threads t
               LEFT JOIN compactions c ON c.id = t.active_compaction_id
               WHERE t.id = ?1 AND t.user_id = ?2
               LIMIT 1`,
            )
            .bind(threadId, auth.session.userId),
          auth.db
            .prepare(`SELECT moderation_opt_out FROM user_preferences WHERE user_id = ?1 LIMIT 1`)
            .bind(auth.session.userId),
        ];

        let byokBatchIndex = -1;
        let policyBatchIndex = -1;
        let balanceBatchIndex = -1;

        if (!hasSessionKey) {
          if (hasEncryptionKey) {
            byokBatchIndex = preReadStmts.length;
            preReadStmts.push(
              auth.db
                .prepare(
                  `SELECT ciphertext, iv, preferred_model
                   FROM byok_credentials
                   WHERE user_id = ?1 AND expires_at > ?2
                   LIMIT 1`,
                )
                .bind(auth.session.userId, now),
            );
          }
          policyBatchIndex = preReadStmts.length;
          preReadStmts.push(
            auth.db
              .prepare(`SELECT key, value_json FROM app_settings WHERE key IN (?1, ?2) LIMIT 2`)
              .bind("credits.daily_limit_inr", "credits.expires_at"),
          );
          balanceBatchIndex = preReadStmts.length;
          preReadStmts.push(
            auth.db
              .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = ?1 AND usage_date = ?2 LIMIT 1`)
              .bind(auth.session.userId, usageDate),
          );
        }

        const preResults = await auth.db.batch(preReadStmts);

        const threadRows = (preResults[0]?.results ?? []) as ReadonlyArray<{
          id: string;
          title: string;
          title_source: string;
          mode: string;
          active_compaction_id: string | null;
          active_compaction_summary: string | null;
        }>;
        const thread = threadRows[0] ?? null;
        if (thread === null) {
          return errorEnvelope({
            requestId,
            statusCode: 404,
            responseCode: "THREAD_NOT_FOUND",
            message: "Thread not found.",
            retryable: false,
          });
        }

        const messageText = asString(body?.["message"]);
        if (messageText.length === 0 || messageText.length > 16_000) {
          return errorEnvelope({
            requestId,
            statusCode: 400,
            responseCode: "INVALID_MESSAGE",
            message: "Message must be between 1 and 16000 characters.",
            retryable: false,
          });
        }

        const prefRows = (preResults[1]?.results ?? []) as ReadonlyArray<{ moderation_opt_out: number }>;
        const prefs = prefRows[0] ?? null;

        if (
          prefs?.moderation_opt_out !== 1 &&
          c.env.MODERATION_API_KEY !== undefined &&
          c.env.MODERATION_API_KEY.length > 0 &&
          c.env.MODERATION_BASE_URL !== undefined &&
          c.env.MODERATION_BASE_URL.length > 0
        ) {
          const verdict = await moderateInput(
            {
              baseUrl: c.env.MODERATION_BASE_URL,
              apiKey: c.env.MODERATION_API_KEY,
              model: c.env.MODERATION_MODEL_NAME ?? "omni-moderation-latest",
              failMode: c.env.MODERATION_FAIL_MODE === "open" ? "open" : "closed",
            },
            messageText,
          );
          if (!verdict.allowed) {
            return errorEnvelope({
              requestId,
              statusCode: verdict.statusCode,
              responseCode: verdict.responseCode,
              message:
                verdict.responseCode === "INPUT_FLAGGED"
                  ? "Input flagged by moderation."
                  : "Moderation service unavailable.",
              retryable: verdict.statusCode === 503,
              details: { categories: verdict.flaggedCategories.join(",") },
            });
          }
        }

        const hostedBase = (c.env.HOSTED_AI_BASE_URL ?? "https://api.sarvam.ai/v2").trim();
        let creds: ResolvedAiCreds | null = null;
        if (hasSessionKey) {
          creds = {
            baseUrl: hostedBase,
            apiKey: sessionKey,
            source: "byok_session",
            preferredModel: "sarvam-105b",
          };
        } else {
          if (byokBatchIndex >= 0 && hasEncryptionKey && c.env.CREDENTIAL_ENCRYPTION_KEY !== undefined) {
            const savedRows = (preResults[byokBatchIndex]?.results ?? []) as ReadonlyArray<{
              ciphertext: string;
              iv: string;
              preferred_model: string | null;
            }>;
            const saved = savedRows[0] ?? null;
            if (saved !== null) {
              try {
                const apiKey = await decryptWithAad(
                  { ciphertext: saved.ciphertext, iv: saved.iv },
                  c.env.CREDENTIAL_ENCRYPTION_KEY,
                  auth.session.userId,
                );
                creds = {
                  baseUrl: hostedBase,
                  apiKey,
                  source: "byok_saved",
                  preferredModel: saved.preferred_model ?? "sarvam-105b",
                };
              } catch {
                // Fall through to hosted key if decryption key rotated.
              }
            }
          }
          if (creds === null && c.env.SARVAM_API_KEY !== undefined && c.env.SARVAM_API_KEY.length > 0) {
            creds = {
              baseUrl: hostedBase,
              apiKey: c.env.SARVAM_API_KEY,
              source: "hosted",
              preferredModel: "sarvam-105b",
            };
          }
        }

        if (creds === null) {
          return errorEnvelope({
            requestId,
            statusCode: 503,
            responseCode: "AI_PROVIDER_UNCONFIGURED",
            message: "No hosted or BYOK API key is configured.",
            retryable: false,
          });
        }

        const selectedModel = asString(body?.["model"]) || creds.preferredModel;
        const contextLengthRaw = Number(body?.["contextLength"] ?? "128000");
        const contextLength = Number.isFinite(contextLengthRaw) && contextLengthRaw > 0 ? contextLengthRaw : 128_000;
        const estimatedInr = 0.5;
        let reservationId: string | null = null;

        if (creds.source === "hosted") {
          const policyRows = (policyBatchIndex >= 0 ? preResults[policyBatchIndex]?.results ?? [] : []) as ReadonlyArray<AppSettingRow>;
          const policy = parseCreditPolicyRows(policyRows, now);
          const check = evaluateCreditPolicy(policy);
          if (!check.allowed) {
            return errorEnvelope({
              requestId,
              statusCode: 402,
              responseCode: check.responseCode ?? "HOSTED_CREDITS_DISABLED",
              message: "Hosted credits unavailable.",
              retryable: false,
            });
          }
          const balRows = (balanceBatchIndex >= 0 ? preResults[balanceBatchIndex]?.results ?? [] : []) as ReadonlyArray<{
            spent_inr: number;
            reserved_inr: number;
          }>;
          const bal = balRows[0] ?? null;
          const currentUsed = (bal?.spent_inr ?? 0) + (bal?.reserved_inr ?? 0);
          if (currentUsed + estimatedInr > policy.dailyLimitInr) {
            return errorEnvelope({
              requestId,
              statusCode: 429,
              responseCode: "DAILY_CREDIT_LIMIT_REACHED",
              message: "Daily hosted credit limit reached.",
              retryable: false,
            });
          }
          reservationId = `res_${crypto.randomUUID()}`;
        }

        // Wave 2: Atomically reserve hosted credit (if hosted), persist user message,
        // load needed active prompts, run compaction aggregate pre-check, and fetch recent window.
        const userMsgId = `msg_${crypto.randomUUID()}`;
        const promptSlugs = [`mode.${thread.mode}`, "chat.system", "compaction.summarize"];
        if (thread.title_source === "pending") {
          promptSlugs.push("title.generate");
        }
        const promptsStmt = buildActivePromptsStatement(auth.db, promptSlugs);

        const wave2Stmts: D1PreparedStatement[] = [];
        if (reservationId !== null) {
          wave2Stmts.push(
            auth.db
              .prepare(
                `INSERT INTO credit_balances (user_id, usage_date, spent_inr, reserved_inr, updated_at)
                 VALUES (?1, ?2, 0, ?3, ?4)
                 ON CONFLICT(user_id, usage_date) DO UPDATE SET reserved_inr = reserved_inr + ?3, updated_at = ?4`,
              )
              .bind(auth.session.userId, usageDate, estimatedInr, now),
            auth.db
              .prepare(
                `INSERT INTO credit_reservations (id, user_id, usage_date, estimated_inr, status, expires_at, created_at)
                 VALUES (?1, ?2, ?3, ?4, 'reserved', ?5, ?6)`,
              )
              .bind(reservationId, auth.session.userId, usageDate, estimatedInr, now + 120_000, now),
          );
        }
        wave2Stmts.push(
          auth.db
            .prepare(
              `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
               VALUES (?1, ?2, 'user', ?3, ?4, ?5)`,
            )
            .bind(userMsgId, threadId, messageText, estimateTokens(messageText), now),
        );

        const promptsBatchIndex = promptsStmt !== null ? wave2Stmts.length : -1;
        if (promptsStmt !== null) {
          wave2Stmts.push(promptsStmt);
        }
        const precheckBatchIndex = wave2Stmts.length;
        wave2Stmts.push(auth.db.prepare(COMPACTION_PRECHECK_SQL).bind(threadId));
        const recentBatchIndex = wave2Stmts.length;
        wave2Stmts.push(
          auth.db
            .prepare(
              `SELECT role, content_text FROM messages
               WHERE thread_id = ?1 AND compaction_id IS NULL
               ORDER BY created_at ASC, id ASC LIMIT 40`,
            )
            .bind(threadId),
        );

        const wave2Results = await auth.db.batch(wave2Stmts);

        try {
          const promptRows = (
            promptsBatchIndex >= 0 ? wave2Results[promptsBatchIndex]?.results ?? [] : []
          ) as ReadonlyArray<ActivePromptRow>;
          const promptMap = parsePromptRows(promptRows);

          const precheckRows = (wave2Results[precheckBatchIndex]?.results ?? []) as ReadonlyArray<{
            cnt: number;
            total_tokens: number;
          }>;
          const precheckCount = Number(precheckRows[0]?.cnt ?? 0);
          const precheckTokens = Number(precheckRows[0]?.total_tokens ?? 0);

          let activeCompactionSummary = thread.active_compaction_summary ?? "";
          let recentMessages = (wave2Results[recentBatchIndex]?.results ?? []) as ReadonlyArray<{
            role: string;
            content_text: string;
          }>;

          const compactPrompt = promptMap.get("compaction.summarize") ?? null;
          if (
            compactPrompt !== null &&
            precheckCount >= 4 &&
            shouldCompactOnPromptSend(precheckTokens, contextLength)
          ) {
            const compactionResult = await runCompactionIfNeeded(
              auth.db,
              { baseUrl: creds.baseUrl, apiKey: creds.apiKey },
              selectedModel,
              contextLength,
              threadId,
              compactPrompt.contentMd,
              now,
            );
            if (compactionResult.compacted) {
              activeCompactionSummary = compactionResult.summaryMarkdown ?? activeCompactionSummary;
              const refreshedRes = await auth.db
                .prepare(
                  `SELECT role, content_text FROM messages
                   WHERE thread_id = ?1 AND compaction_id IS NULL
                   ORDER BY created_at ASC, id ASC LIMIT 40`,
                )
                .bind(threadId)
                .all<{ role: string; content_text: string }>();
              recentMessages = refreshedRes.results ?? [];
            }
          }

          const systemPromptRec =
            promptMap.get(`mode.${thread.mode}`) ?? promptMap.get("chat.system") ?? null;

          const systemPrompt =
            systemPromptRec !== null
              ? renderPromptTemplate(
                  systemPromptRec.contentMd,
                  {
                    active_node_context: asString(body?.["activeNodeContext"]),
                    compaction_summary: activeCompactionSummary,
                  },
                  systemPromptRec.allowedVars,
                )
              : "You are a concise technical mentor.";

          const titlePrompt = promptMap.get("title.generate") ?? null;
          const titlePromise =
            thread.title_source === "pending"
              ? generateThreadTitle(
                  { baseUrl: creds.baseUrl, apiKey: creds.apiKey, model: selectedModel },
                  messageText,
                  titlePrompt?.contentMd ?? DEFAULT_TITLE_PROMPT_MD,
                )
              : null;

          const completionPromise = createChatCompletion(
            { baseUrl: creds.baseUrl, apiKey: creds.apiKey },
            {
              model: selectedModel,
              messages: [
                { role: "system", content: systemPrompt },
                ...recentMessages.map((m) => ({
                  role: (m.role === "assistant" ? "assistant" : "user") as "user" | "assistant",
                  content: m.content_text,
                })),
              ],
            },
          );

          const [completionSettled, titleSettled] = await Promise.allSettled([
            completionPromise,
            titlePromise ?? Promise.resolve(null),
          ]);
          if (completionSettled.status === "rejected") {
            throw completionSettled.reason;
          }
          const completion = completionSettled.value;

          const assistantMsgId = `msg_${crypto.randomUUID()}`;
          let updatedTitle = thread.title;
          let updatedTitleSource = thread.title_source;
          let attemptedAutoTitle = false;
          if (titleSettled.status === "fulfilled" && titleSettled.value !== null) {
            updatedTitle = titleSettled.value.title;
            updatedTitleSource = titleSettled.value.source;
            attemptedAutoTitle = true;
          }

          const endNow = Date.now();
          const batchStmts: D1PreparedStatement[] = [
            auth.db
              .prepare(
                `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
                 VALUES (?1, ?2, 'assistant', ?3, ?4, ?5)`,
              )
              .bind(assistantMsgId, threadId, completion.content, completion.usage.completionTokens || estimateTokens(completion.content), endNow),
            auth.db
              .prepare(
                `UPDATE threads
                 SET last_activity_at = ?1, expires_at = ?2
                 WHERE id = ?3`,
              )
              .bind(endNow, endNow + THIRTY_DAYS_MS, threadId),
          ];

          const titleStmtIndex = attemptedAutoTitle ? batchStmts.length : -1;
          if (attemptedAutoTitle) {
            batchStmts.push(
              auth.db
                .prepare(
                  `UPDATE threads
                   SET title = ?1, title_source = ?2
                   WHERE id = ?3 AND title_source = 'pending'`,
                )
                .bind(updatedTitle, updatedTitleSource, threadId),
            );
          }

          if (reservationId !== null) {
            const actualInr = Math.max(0.01, Number(((completion.usage.totalTokens / 1000) * 0.05).toFixed(4)));
            batchStmts.push(
              auth.db
                .prepare(`UPDATE credit_reservations SET status = 'settled', actual_inr = ?1 WHERE id = ?2`)
                .bind(actualInr, reservationId),
              auth.db
                .prepare(
                  `UPDATE credit_balances
                   SET reserved_inr = MAX(0, reserved_inr - ?1), spent_inr = spent_inr + ?2, updated_at = ?3
                   WHERE user_id = ?4 AND usage_date = ?5`,
                )
                .bind(estimatedInr, actualInr, endNow, auth.session.userId, usageDate),
            );
          }

          const batchResults = await auth.db.batch(batchStmts);

          if (titleStmtIndex >= 0 && (batchResults[titleStmtIndex]?.meta.changes ?? 0) === 0) {
            const latestThread = await auth.db
              .prepare(`SELECT title, title_source FROM threads WHERE id = ?1`)
              .bind(threadId)
              .first<{ title: string; title_source: string }>();
            if (latestThread !== null) {
              updatedTitle = latestThread.title;
              updatedTitleSource = latestThread.title_source;
            }
          }

          return okEnvelope({
            requestId,
            data: {
              threadId,
              title: updatedTitle,
              titleSource: updatedTitleSource,
              userMessageId: userMsgId,
              assistantMessage: {
                id: assistantMsgId,
                role: "assistant",
                contentText: completion.content,
                createdAt: endNow,
              },
              model: completion.model,
              usage: completion.usage,
              credentialSource: creds.source,
            },
            message: "Turn completed.",
          });
        } catch {
          if (reservationId !== null) {
            await auth.db.batch([
              auth.db.prepare(`UPDATE credit_reservations SET status = 'released' WHERE id = ?1`).bind(reservationId),
              auth.db
                .prepare(
                  `UPDATE credit_balances SET reserved_inr = MAX(0, reserved_inr - ?1), updated_at = ?2
                   WHERE user_id = ?3 AND usage_date = ?4`,
                )
                .bind(estimatedInr, Date.now(), auth.session.userId, usageDate),
            ]);
          }
          return errorEnvelope({
            requestId,
            statusCode: 502,
            responseCode: "TURN_UPSTREAM_FAILED",
            message: "Could not generate a response.",
            retryable: true,
          });
        }
      },
    );
  });

  app.post("/api/threads/:id/export-git/prepare", async (c: AppContext) => {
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
    const thread = await auth.db
      .prepare(`SELECT id, last_export_hash FROM threads WHERE id = ?1 AND user_id = ?2`)
      .bind(threadId, auth.session.userId)
      .first<{ id: string; last_export_hash: string | null }>();
    if (thread === null) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 404,
          responseCode: "THREAD_NOT_FOUND",
          message: "Thread not found.",
          retryable: false,
        }),
      );
    }
    const parsed = await readBoundedJson(c, 512 * 1024);
    if (!parsed.ok) {
      return parsed.response;
    }
    const body = asRecord(parsed.data);
    const rawFiles = Array.isArray(body?.["files"]) ? body["files"] : [];
    const files: ExportFileEntry[] = rawFiles
      .map((item) => {
        const rec = asRecord(item);
        return rec !== null && typeof rec["path"] === "string" && typeof rec["content"] === "string"
          ? { path: rec["path"], content: rec["content"] }
          : null;
      })
      .filter((entry): entry is ExportFileEntry => entry !== null);

    const validation = validateExportFiles(files);
    if (!validation.ok) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: validation.responseCode ?? "INVALID_EXPORT",
          message: validation.message ?? "Invalid export payload.",
          retryable: false,
        }),
      );
    }
    const now = Date.now();
    const countRow = await auth.db
      .prepare(`SELECT COUNT(*) AS cnt FROM exported_repos WHERE user_id = ?1 AND created_at > ?2`)
      .bind(auth.session.userId, now - TWENTY_FOUR_HOURS_MS)
      .first<{ cnt: number }>();

    const nextHash = await computeCanonicalExportHash(files);
    const gate = canExportGit(thread.last_export_hash, nextHash, countRow?.cnt ?? 0);
    if (!gate.allowed) {
      if (gate.statusCode === 429) {
        return jsonResponse<null>(
          requestId,
          errorEnvelope({
            requestId,
            statusCode: 429,
            responseCode: gate.responseCode,
            message: "Daily Git export limit reached.",
            retryable: false,
          }),
        );
      }
      return jsonResponse(
        requestId,
        okEnvelope({
          requestId,
          responseCode: "NO_CHANGES_TO_EXPORT",
          data: { changed: false, contentSha256: nextHash },
          message: "No changes since the last export.",
        }),
      );
    }
    const repoName = `prismoar-${threadId.slice(0, 12)}-${now}`;
    await auth.db
      .prepare(
        `INSERT INTO exported_repos (repo_name, user_id, thread_id, branch, content_sha256, status, created_at, expires_at)
         VALUES (?1, ?2, ?3, 'main', ?4, 'pending_push', ?5, ?6)`,
      )
      .bind(repoName, auth.session.userId, threadId, nextHash, now, now + TWENTY_FOUR_HOURS_MS)
      .run();

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { changed: true, repoName, branch: "main", contentSha256: nextHash, expiresAt: now + TWENTY_FOUR_HOURS_MS },
        message: "Git export prepared.",
      }),
    );
  });

  app.patch("/api/threads/:id/export-git/head", async (c: AppContext) => {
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
    const parsed = await readBoundedJson(c, 8 * 1024);
    if (!parsed.ok) {
      return parsed.response;
    }
    const body = asRecord(parsed.data);
    const repoName = asString(body?.["repoName"]);
    const headSha = asString(body?.["headSha"]);
    const contentSha256 = asString(body?.["contentSha256"]);
    if (repoName.length === 0 || headSha.length === 0 || contentSha256.length === 0) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_PAYLOAD",
          message: "repoName, headSha, and contentSha256 are required.",
          retryable: false,
        }),
      );
    }
    await auth.db.batch([
      auth.db
        .prepare(
          `UPDATE exported_repos SET head_sha = ?1, status = 'active'
           WHERE repo_name = ?2 AND user_id = ?3 AND thread_id = ?4`,
        )
        .bind(headSha, repoName, auth.session.userId, threadId),
      auth.db
        .prepare(`UPDATE threads SET last_export_hash = ?1 WHERE id = ?2 AND user_id = ?3`)
        .bind(contentSha256, threadId, auth.session.userId),
    ]);
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { repoName, headSha, status: "active" },
        message: "Git export finalized.",
      }),
    );
  });

  app.post("/api/threads/import-json", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    const rawText = await c.req.text();
    return runWithOptionalIdempotency(
      c,
      auth.db,
      auth.session.userId,
      "thread.import",
      rawText,
      async (): Promise<ApiEnvelope<unknown>> => {
        if (rawText.length === 0 || rawText.length > 512_000) {
          return errorEnvelope({
            requestId,
            statusCode: 400,
            responseCode: "INVALID_IMPORT_SIZE",
            message: "Import JSON must be between 1 and 512000 characters.",
            retryable: false,
          });
        }
        const parsed = parseJsonRecord(rawText);
        const title = sanitizeManualTitle(asString(parsed?.["title"]), 80) || "Imported thread";
        const mode = VALID_MODES.has(asString(parsed?.["mode"])) ? asString(parsed?.["mode"]) : "guided_chat";
        const rawMessages = Array.isArray(parsed?.["messages"]) ? parsed["messages"] : [];
        if (rawMessages.length === 0 || rawMessages.length > 200) {
          return errorEnvelope({
            requestId,
            statusCode: 400,
            responseCode: "INVALID_IMPORT_MESSAGES",
            message: "Import must contain 1 to 200 messages.",
            retryable: false,
          });
        }
        const importHash = await sha256Hex(rawText);
        const existing = await auth.db
          .prepare(`SELECT id FROM threads WHERE user_id = ?1 AND import_hash = ?2`)
          .bind(auth.session.userId, importHash)
          .first<{ id: string }>();
        if (existing !== null) {
          return okEnvelope({
            requestId,
            data: { id: existing.id, deduplicated: true },
            message: "Thread was already imported.",
          });
        }
        const threadId = `thr_${crypto.randomUUID()}`;
        const now = Date.now();
        const stmts: D1PreparedStatement[] = [
          auth.db
            .prepare(
              `INSERT INTO threads (id, user_id, title, title_source, mode, import_hash, last_activity_at, expires_at, created_at)
               VALUES (?1, ?2, ?3, 'manual', ?4, ?5, ?6, ?7, ?8)`,
            )
            .bind(threadId, auth.session.userId, title, mode, importHash, now, now + THIRTY_DAYS_MS, now),
        ];
        const normalizedMessages: NormalizedImportMessage[] = [];
        rawMessages.forEach((item, idx) => {
          const rec = asRecord(item);
          const role: "user" | "assistant" = rec?.["role"] === "assistant" ? "assistant" : "user";
          const content = typeof rec?.["contentText"] === "string" ? rec["contentText"] : "";
          if (content.length > 0) {
            const slicedContent = content.slice(0, 16_000);
            normalizedMessages.push({
              id: `msg_${crypto.randomUUID()}`,
              threadId,
              role,
              contentText: slicedContent,
              tokenEstimate: estimateTokens(slicedContent),
              createdAt: now + idx,
            });
          }
        });
        stmts.push(...buildChunkedMessageInsertStatements(auth.db, normalizedMessages));
        await auth.db.batch(stmts);
        return okEnvelope({
          requestId,
          statusCode: 201,
          data: { id: threadId, deduplicated: false },
          message: "Thread imported.",
        });
      },
    );
  });

  app.get("/api/me/credits", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const now = Date.now();
    const policy = await getCreditPolicy(auth.db, now);
    const bal = await auth.db
      .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = ?1 AND usage_date = ?2`)
      .bind(auth.session.userId, utcDateKey(now))
      .first<{ spent_inr: number; reserved_inr: number }>();
    const hasSavedByok = await auth.db
      .prepare(`SELECT expires_at FROM byok_credentials WHERE user_id = ?1 AND expires_at > ?2`)
      .bind(auth.session.userId, now)
      .first<{ expires_at: number }>();

    const used = (bal?.spent_inr ?? 0) + (bal?.reserved_inr ?? 0);
    const percentUsed =
      policy.dailyLimitInr > 0 ? Math.min(100, Number(((used / policy.dailyLimitInr) * 100).toFixed(2))) : 100;

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: {
          percentUsed,
          dailyLimitInr: policy.dailyLimitInr,
          expiresAt: policy.expiresAtIso,
          byokSaved: hasSavedByok !== null,
          byokExpiresAt: hasSavedByok?.expires_at ?? null,
        },
        message: "Credit status loaded.",
      }),
    );
  });

  app.get("/api/me/preferences", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const row = await auth.db
      .prepare(`SELECT moderation_opt_out, doc_intel_provider FROM user_preferences WHERE user_id = ?1`)
      .bind(auth.session.userId)
      .first<{ moderation_opt_out: number; doc_intel_provider: string }>();

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: {
          moderationOptOut: row?.moderation_opt_out === 1,
          docIntelProvider: row?.doc_intel_provider ?? "sarvam",
        },
        message: "Preferences loaded.",
      }),
    );
  });

  app.patch("/api/me/preferences", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    const parsed = await readBoundedJson(c, 8 * 1024);
    if (!parsed.ok) {
      return parsed.response;
    }
    const body = asRecord(parsed.data);
    const modOptOut = body?.["moderationOptOut"] === true ? 1 : 0;
    const providerRaw = asString(body?.["docIntelProvider"]);
    const docIntelProvider = providerRaw === "azure" ? "azure" : "sarvam";
    const now = Date.now();
    await auth.db
      .prepare(
        `INSERT INTO user_preferences (user_id, moderation_opt_out, doc_intel_provider, updated_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(user_id) DO UPDATE SET
           moderation_opt_out = excluded.moderation_opt_out,
           doc_intel_provider = excluded.doc_intel_provider,
           updated_at = excluded.updated_at`,
      )
      .bind(auth.session.userId, modOptOut, docIntelProvider, now)
      .run();

    await writeAuditLog(auth.db, {
      scope: "user",
      actorUserId: auth.session.userId,
      actorRole: auth.session.effectiveRole,
      actorDisplay: auth.session.displayName,
      action: "preferences.update",
      resourceType: "user_preferences",
      resourceId: auth.session.userId,
      summary: "Updated personal workspace preferences.",
      diff: { moderationOptOut: modOptOut === 1, docIntelProvider },
      requestId,
      nowMs: now,
    });

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { moderationOptOut: modOptOut === 1, docIntelProvider },
        message: "Preferences saved.",
      }),
    );
  });

  app.get("/api/me/identities", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const rows = await auth.db
      .prepare(`SELECT provider, provider_user_id, created_at FROM user_identities WHERE user_id = ?1 LIMIT 20`)
      .bind(auth.session.userId)
      .all<{ provider: string; provider_user_id: string; created_at: number }>();

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: (rows.results ?? []).map((r) => ({
          provider: r.provider,
          providerUserId: r.provider_user_id,
          createdAt: r.created_at,
        })),
        message: "Connected identities loaded.",
      }),
    );
  });

  app.delete("/api/me/identities/:provider", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    const provider = c.req.param("provider") ?? "";
    const deleteResult = await auth.db
      .prepare(
        `DELETE FROM user_identities
         WHERE user_id = ?1 AND provider = ?2
           AND (SELECT COUNT(*) FROM user_identities WHERE user_id = ?1) > 1`,
      )
      .bind(auth.session.userId, provider)
      .run();
    if ((deleteResult.meta?.changes ?? 0) === 0) {
      const targetRow = await auth.db
        .prepare(
          `SELECT 1 AS found FROM user_identities WHERE user_id = ?1 AND provider = ?2 LIMIT 1`,
        )
        .bind(auth.session.userId, provider)
        .first<{ found: number }>();
      if (targetRow === null) {
        return jsonResponse<null>(
          requestId,
          errorEnvelope({
            requestId,
            statusCode: 404,
            responseCode: "IDENTITY_NOT_FOUND",
            message: "Linked identity was not found.",
            retryable: false,
          }),
        );
      }
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "CANNOT_UNLINK_LAST_IDENTITY",
          message: "At least one linked identity must remain.",
          retryable: false,
        }),
      );
    }

    await writeAuditLog(auth.db, {
      scope: "user",
      actorUserId: auth.session.userId,
      actorRole: auth.session.effectiveRole,
      actorDisplay: auth.session.displayName,
      action: "identity.unlink",
      resourceType: "user_identity",
      resourceId: provider,
      summary: `Unlinked ${provider} identity.`,
      requestId,
    });
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { provider, unlinked: true },
        message: "Identity unlinked.",
      }),
    );
  });

  app.get("/api/me/audit-logs", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const enabled = await getAppSetting(auth.db, "audit.user_log_enabled");
    if (enabled === false) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 403,
          responseCode: "FEATURE_DISABLED",
          message: "User audit log is disabled by administrator.",
          retryable: false,
        }),
      );
    }
    const entries = await queryAuditLogs(auth.db, {
      scope: "user",
      actorUserId: auth.session.userId,
      limit: 50,
    });
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: entries,
        message: "Activity log loaded.",
      }),
    );
  });

  app.post("/api/settings/sarvam", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    if (c.env.CREDENTIAL_ENCRYPTION_KEY === undefined || c.env.CREDENTIAL_ENCRYPTION_KEY.length === 0) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 503,
          responseCode: "ENCRYPTION_UNAVAILABLE",
          message: "Encryption key is not configured.",
          retryable: false,
        }),
      );
    }
    const parsed = await readBoundedJson(c, 8 * 1024);
    if (!parsed.ok) {
      return parsed.response;
    }
    const body = asRecord(parsed.data);
    const apiKey = asString(body?.["apiKey"]);
    const planTier = VALID_PLAN_TIERS.has(asString(body?.["planTier"])) ? asString(body?.["planTier"]) : "payg";
    const maxOutputTokens = Math.max(256, Math.min(32_768, Number(body?.["maxOutputTokens"] ?? 4096) || 4096));
    const preferredModel = asString(body?.["preferredModel"]) || null;
    if (apiKey.length < 8) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_API_KEY",
          message: "API key is required.",
          retryable: false,
        }),
      );
    }
    const encrypted = await encryptWithAad(apiKey, c.env.CREDENTIAL_ENCRYPTION_KEY, auth.session.userId);
    const now = Date.now();
    await auth.db
      .prepare(
        `INSERT INTO byok_credentials (user_id, ciphertext, iv, key_version, plan_tier, max_output_tokens, preferred_model, expires_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(user_id) DO UPDATE SET
           ciphertext = excluded.ciphertext,
           iv = excluded.iv,
           key_version = excluded.key_version,
           plan_tier = excluded.plan_tier,
           max_output_tokens = excluded.max_output_tokens,
           preferred_model = excluded.preferred_model,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`,
      )
      .bind(
        auth.session.userId,
        encrypted.ciphertext,
        encrypted.iv,
        c.env.CREDENTIAL_KEY_VERSION ?? "v1",
        planTier,
        maxOutputTokens,
        preferredModel,
        now + FIFTEEN_DAYS_MS,
        now,
      )
      .run();

    await writeAuditLog(auth.db, {
      scope: "user",
      actorUserId: auth.session.userId,
      actorRole: auth.session.effectiveRole,
      actorDisplay: auth.session.displayName,
      action: "byok.save",
      resourceType: "byok_credential",
      resourceId: auth.session.userId,
      summary: "Saved encrypted BYOK credential (15d TTL).",
      requestId,
      nowMs: now,
    });

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { saved: true, last4: maskSecretHint(apiKey), expiresAt: now + FIFTEEN_DAYS_MS },
        message: "BYOK key encrypted and saved.",
      }),
    );
  });

  app.delete("/api/settings/sarvam", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    await auth.db
      .prepare(`DELETE FROM byok_credentials WHERE user_id = ?1`)
      .bind(auth.session.userId)
      .run();
    await writeAuditLog(auth.db, {
      scope: "user",
      actorUserId: auth.session.userId,
      actorRole: auth.session.effectiveRole,
      actorDisplay: auth.session.displayName,
      action: "byok.delete",
      resourceType: "byok_credential",
      resourceId: auth.session.userId,
      summary: "Removed saved BYOK credential.",
      requestId,
    });
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { deleted: true },
        message: "Saved BYOK key removed.",
      }),
    );
  });
}
