import type { Hono } from "hono";
import { errorEnvelope, okEnvelope } from "../../../shared/api-envelope.js";
import { asTrimmedString, parseRecord } from "../../../shared/runtime-guards.js";
import type { AppEnv } from "../../env.js";
import { pushInitialCommitToArtifacts } from "../../git-pack-push.js";
import {
  canExportGit,
  computeCanonicalExportHash,
  DEFAULT_MAX_EXPORTS_PER_24H,
  validateExportFiles,
  type ExportFileEntry,
} from "../../git-export-guard.js";
import {
  jsonResponse,
  readBoundedJson,
  requireCsrf,
  requireSession,
  setDebugInfo,
  type AppContext,
  type AppVariables,
} from "../../http-utils.js";
import { TWENTY_FOUR_HOURS_MS } from "./ai-credentials.js";

const HEX_SHA_PATTERN = /^[0-9a-f]{7,64}$/i;

/**
 * Registers workspace Git snapshot export prepare and head finalization routes.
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
    const now = Date.now();
    const thread = await auth.db
      .prepare(`SELECT id, last_export_hash FROM threads WHERE id = ?1 AND user_id = ?2 AND expires_at > ?3`)
      .bind(threadId, auth.session.userId, now)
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
    const body = parseRecord(parsed.data);
    if (body === null || !Array.isArray(body["files"])) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_PAYLOAD",
          message: "files must be an array of file entries.",
          retryable: false,
        }),
      );
    }
    const files: ExportFileEntry[] = [];
    for (const item of body["files"]) {
      const rec = parseRecord(item);
      if (rec === null || typeof rec["path"] !== "string" || typeof rec["content"] !== "string") {
        return jsonResponse<null>(
          requestId,
          errorEnvelope({
            requestId,
            statusCode: 400,
            responseCode: "INVALID_PAYLOAD",
            message: "Each export file entry must include string path and content fields.",
            retryable: false,
          }),
        );
      }
      files.push({ path: rec["path"], content: rec["content"] });
    }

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

    const nextHash = await computeCanonicalExportHash(files);
    const noOpGate = canExportGit(thread.last_export_hash, nextHash, 0);
    if (!noOpGate.allowed) {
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

    const insertNow = Date.now();
    const repoName = `prismoar-${threadId.slice(0, 12)}-${insertNow}-${crypto.randomUUID().slice(0, 8)}`;
    const insertRes = await auth.db
      .prepare(
        `INSERT INTO exported_repos (repo_name, user_id, thread_id, branch, content_sha256, status, created_at, expires_at)
         SELECT ?1, ?2, ?3, 'main', ?4, 'pending_push', ?5, ?6
         WHERE (SELECT COUNT(*) FROM exported_repos WHERE user_id = ?2 AND created_at > ?7) < ?8`,
      )
      .bind(
        repoName,
        auth.session.userId,
        threadId,
        nextHash,
        insertNow,
        insertNow + TWENTY_FOUR_HOURS_MS,
        insertNow - TWENTY_FOUR_HOURS_MS,
        DEFAULT_MAX_EXPORTS_PER_24H,
      )
      .run();

    if ((insertRes.meta.changes ?? 0) === 0) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 429,
          responseCode: "EXPORT_RATE_LIMITED",
          message: "Daily Git export limit reached.",
          retryable: false,
        }),
      );
    }

    let remoteUrl: string | undefined;
    let cloneToken: string | undefined;
    let headSha: string | undefined;
    let exportStatus: "pending_push" | "active" = "pending_push";
    if (c.env.ARTIFACTS !== undefined) {
      try {
        const created = await c.env.ARTIFACTS.create(repoName, {
          description: "PrismOar thread snapshot (expires in 24h)",
          setDefaultBranch: "main",
        });
        remoteUrl = created.remote;

        const pushed = await pushInitialCommitToArtifacts({
          remoteUrl: created.remote,
          writeToken: created.token,
          branch: "main",
          files,
          message: `PrismOar snapshot (${threadId.slice(0, 12)})`,
          timestampSec: Math.floor(insertNow / 1000),
        });
        headSha = pushed.commitSha;

        // Mint a read-only clone token and revoke the temporary write token before activating.
        const repo = await c.env.ARTIFACTS.get(repoName);
        let readTokenPlaintext: string;
        try {
          const readTok = await repo.createToken("read", TWENTY_FOUR_HOURS_MS / 1000);
          const revoked = await repo.revokeToken(created.token);
          if (!revoked) {
            throw new Error("Failed to revoke temporary write token.");
          }
          readTokenPlaintext = readTok.plaintext;
        } finally {
          const disposeSymbol = (Symbol as { readonly dispose?: symbol }).dispose;
          if (disposeSymbol !== undefined) {
            const maybeDispose = Reflect.get(repo, disposeSymbol);
            if (typeof maybeDispose === "function") {
              (maybeDispose as () => void).call(repo);
            }
          }
        }
        cloneToken = readTokenPlaintext;

        await auth.db.batch([
          auth.db
            .prepare(
              `UPDATE exported_repos
               SET head_sha = ?1, status = 'active'
               WHERE repo_name = ?2 AND user_id = ?3 AND thread_id = ?4`,
            )
            .bind(headSha, repoName, auth.session.userId, threadId),
          auth.db
            .prepare(
              `UPDATE threads SET last_export_hash = ?1 WHERE id = ?2 AND user_id = ?3`,
            )
            .bind(nextHash, threadId, auth.session.userId),
        ]);
        exportStatus = "active";
      } catch (err: unknown) {
        const errName = err instanceof Error ? err.name : "UnknownError";
        const errCode =
          typeof err === "object" && err !== null && "code" in err && typeof err.code === "string"
            ? err.code
            : undefined;
        setDebugInfo(c, {
          stage: "artifacts_push",
          errorName: errName,
          ...(errCode !== undefined ? { artifactsCode: errCode } : {}),
        });
        await auth.db
          .prepare(`DELETE FROM exported_repos WHERE repo_name = ?1 AND user_id = ?2 AND status = 'pending_push'`)
          .bind(repoName, auth.session.userId)
          .run();
        if (remoteUrl !== undefined) {
          try {
            await c.env.ARTIFACTS.delete(repoName);
          } catch {
            // Best-effort cleanup of empty repo after failed initial push.
          }
        }
        return jsonResponse<null>(
          requestId,
          errorEnvelope({
            requestId,
            statusCode: 502,
            responseCode: "ARTIFACTS_CREATE_FAILED",
            message: "Could not populate the temporary Git snapshot repository.",
            retryable: true,
          }),
        );
      }
    }

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: {
          changed: true,
          repoName,
          branch: "main",
          contentSha256: nextHash,
          expiresAt: insertNow + TWENTY_FOUR_HOURS_MS,
          status: exportStatus,
          ...(headSha !== undefined ? { headSha } : {}),
          ...(remoteUrl !== undefined ? { remoteUrl } : {}),
          ...(cloneToken !== undefined ? { cloneToken } : {}),
        },
        message:
          exportStatus === "active"
            ? "Git snapshot populated and ready to clone."
            : remoteUrl !== undefined
              ? "Git snapshot repository created. Clone and push your files, then finalize the commit SHA."
              : "Git export prepared.",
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
    const body = parseRecord(parsed.data);
    const repoName = asTrimmedString(body?.["repoName"]);
    const headSha = asTrimmedString(body?.["headSha"]);
    const contentSha256 = asTrimmedString(body?.["contentSha256"]);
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
    if (!HEX_SHA_PATTERN.test(headSha)) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_PAYLOAD",
          message: "headSha must be a valid hexadecimal commit SHA.",
          retryable: false,
        }),
      );
    }
    const now = Date.now();
    const thread = await auth.db
      .prepare(`SELECT id FROM threads WHERE id = ?1 AND user_id = ?2 AND expires_at > ?3`)
      .bind(threadId, auth.session.userId, now)
      .first<{ id: string }>();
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

    const pendingExport = await auth.db
      .prepare(
        `SELECT repo_name
         FROM exported_repos
         WHERE repo_name = ?1 AND user_id = ?2 AND thread_id = ?3
           AND content_sha256 = ?4 AND status = 'pending_push' AND expires_at > ?5`,
      )
      .bind(repoName, auth.session.userId, threadId, contentSha256, now)
      .first<{ repo_name: string }>();

    if (pendingExport === null) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 404,
          responseCode: "EXPORT_NOT_FOUND",
          message: "Pending Git export not found.",
          retryable: false,
        }),
      );
    }

    const [exportRes, threadRes] = await auth.db.batch([
      auth.db
        .prepare(
          `UPDATE exported_repos
           SET head_sha = ?1, status = 'active'
           WHERE repo_name = ?2 AND user_id = ?3 AND thread_id = ?4
             AND content_sha256 = ?5 AND status = 'pending_push' AND expires_at > ?6
             AND EXISTS (
               SELECT 1 FROM threads WHERE id = ?4 AND user_id = ?3 AND expires_at > ?6
             )`,
        )
        .bind(headSha, repoName, auth.session.userId, threadId, contentSha256, now),
      auth.db
        .prepare(
          `UPDATE threads
           SET last_export_hash = ?1
           WHERE id = ?2 AND user_id = ?3 AND expires_at > ?4
             AND EXISTS (
               SELECT 1 FROM exported_repos
               WHERE repo_name = ?5 AND user_id = ?3 AND thread_id = ?2
                 AND content_sha256 = ?1 AND head_sha = ?6
                 AND status = 'active' AND expires_at > ?4
             )`,
        )
        .bind(contentSha256, threadId, auth.session.userId, now, repoName, headSha),
    ]);

    if ((exportRes?.meta.changes ?? 0) !== 1) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 404,
          responseCode: "EXPORT_NOT_FOUND",
          message: "Pending Git export not found.",
          retryable: false,
        }),
      );
    }

    if ((threadRes?.meta.changes ?? 0) !== 1) {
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
        data: { repoName, headSha, status: "active" },
        message: "Git export finalized.",
      }),
    );
  });
}
