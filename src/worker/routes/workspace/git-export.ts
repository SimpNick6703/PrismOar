import type { Hono } from "hono";
import { errorEnvelope, okEnvelope } from "../../../shared/api-envelope.js";
import { normalizeLearningMode } from "../../../shared/modes/registry.js";
import { asRecord, asString } from "../../../shared/type-guards.js";
import { estimateTokens } from "../../compaction.js";
import { sha256Hex } from "../../crypto.js";
import type { AppEnv } from "../../env.js";
import {
  canExportGit,
  computeCanonicalExportHash,
  validateExportFiles,
  type ExportFileEntry,
} from "../../git-export-guard.js";
import {
  jsonResponse,
  requireCsrf,
  requireSession,
  type AppContext,
  type AppVariables,
} from "../../http-utils.js";
import { THIRTY_DAYS_MS, TWENTY_FOUR_HOURS_MS } from "./ai-credentials.js";

/**
 * Registers Git snapshot export and JSON thread import routes.
 */
export function registerWorkspaceGitExportRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: AppVariables }>,
): void {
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
    let body: Record<string, unknown> | null = null;
    try {
      body = asRecord(await c.req.json());
    } catch {
      body = null;
    }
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
    let body: Record<string, unknown> | null = null;
    try {
      body = asRecord(await c.req.json());
    } catch {
      body = null;
    }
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
    if (rawText.length === 0 || rawText.length > 512_000) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_IMPORT_SIZE",
          message: "Import JSON must be between 1 and 512000 characters.",
          retryable: false,
        }),
      );
    }
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = asRecord(JSON.parse(rawText));
    } catch {
      parsed = null;
    }
    const title = asString(parsed?.["title"]) || "Imported thread";
    const mode = normalizeLearningMode(asString(parsed?.["mode"]));
    const rawMessages = Array.isArray(parsed?.["messages"]) ? parsed["messages"] : [];
    if (rawMessages.length === 0 || rawMessages.length > 200) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_IMPORT_MESSAGES",
          message: "Import must contain 1 to 200 messages.",
          retryable: false,
        }),
      );
    }
    const importHash = await sha256Hex(rawText);
    const existing = await auth.db
      .prepare(`SELECT id FROM threads WHERE user_id = ?1 AND import_hash = ?2`)
      .bind(auth.session.userId, importHash)
      .first<{ id: string }>();
    if (existing !== null) {
      return jsonResponse(
        requestId,
        okEnvelope({
          requestId,
          data: { id: existing.id, deduplicated: true },
          message: "Thread was already imported.",
        }),
      );
    }
    const threadId = `thr_${crypto.randomUUID()}`;
    const now = Date.now();
    const stmts: D1PreparedStatement[] = [
      auth.db
        .prepare(
          `INSERT INTO threads (id, user_id, title, title_source, mode, import_hash, last_activity_at, expires_at, created_at)
           VALUES (?1, ?2, ?3, 'manual', ?4, ?5, ?6, ?7, ?8)`,
        )
        .bind(threadId, auth.session.userId, title.slice(0, 80), mode, importHash, now, now + THIRTY_DAYS_MS, now),
    ];
    rawMessages.forEach((item, idx) => {
      const rec = asRecord(item);
      const role = rec?.["role"] === "assistant" ? "assistant" : "user";
      const content = typeof rec?.["contentText"] === "string" ? rec["contentText"] : "";
      if (content.length > 0) {
        stmts.push(
          auth.db
            .prepare(
              `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
            )
            .bind(`msg_${crypto.randomUUID()}`, threadId, role, content.slice(0, 16_000), estimateTokens(content), now + idx),
        );
      }
    });
    await auth.db.batch(stmts);
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        statusCode: 201,
        data: { id: threadId, deduplicated: false },
        message: "Thread imported.",
      }),
    );
  });
}
