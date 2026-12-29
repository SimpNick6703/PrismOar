import type { Hono } from "hono";
import { errorEnvelope, okEnvelope } from "../../../shared/api-envelope.js";
import { asTrimmedString, parseRecord } from "../../../shared/runtime-guards.js";
import type { AppEnv } from "../../env.js";
import {
  canExportGit,
  computeCanonicalExportHash,
  DEFAULT_MAX_EXPORTS_PER_24H,
  validateAndEncodeExportFiles,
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
import { TWENTY_FOUR_HOURS_MS } from "./workspace-helpers.js";
import {
  deleteArtifactsRepoBestEffort,
  provisionAndPushArtifactsRepo,
} from "./git-export-artifacts.js";
import {
  activateExportedRepoBatch,
  cleanupFailedPrepareActivation,
  deletePendingExportRepo,
  findPendingExportRepo,
  insertPendingExportRepo,
  loadActiveThreadForExport,
} from "./git-export-db.js";

const HEX_SHA_PATTERN = /^[0-9a-f]{7,64}$/i;

function parseExportFilesPayload(
  data: unknown,
): { readonly ok: true; readonly files: ExportFileEntry[] } | { readonly ok: false; readonly message: string } {
  const body = parseRecord(data);
  if (body === null || !Array.isArray(body["files"])) {
    return { ok: false, message: "files must be an array of file entries." };
  }
  const files: ExportFileEntry[] = [];
  for (const item of body["files"]) {
    const rec = parseRecord(item);
    if (rec === null || typeof rec["path"] !== "string" || typeof rec["content"] !== "string") {
      return {
        ok: false,
        message: "Each export file entry must include string path and content fields.",
      };
    }
    files.push({ path: rec["path"], content: rec["content"] });
  }
  return { ok: true, files };
}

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
    const thread = await loadActiveThreadForExport(auth.db, threadId, auth.session.userId, Date.now());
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
    const parsedFiles = parseExportFilesPayload(parsed.data);
    if (!parsedFiles.ok) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_PAYLOAD",
          message: parsedFiles.message,
          retryable: false,
        }),
      );
    }

    const validation = validateAndEncodeExportFiles(parsedFiles.files);
    if (!validation.ok) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: validation.responseCode,
          message: validation.message,
          retryable: false,
        }),
      );
    }
    const encodedFiles = validation.encodedFiles;

    const nextHash = await computeCanonicalExportHash(encodedFiles);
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
    const inserted = await insertPendingExportRepo(auth.db, {
      repoName,
      userId: auth.session.userId,
      threadId,
      contentSha256: nextHash,
      now: insertNow,
      expiresAt: insertNow + TWENTY_FOUR_HOURS_MS,
      windowStart: insertNow - TWENTY_FOUR_HOURS_MS,
      maxExportsPer24h: DEFAULT_MAX_EXPORTS_PER_24H,
    });

    if (inserted === 0) {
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
      let provisioned = false;
      try {
        const result = await provisionAndPushArtifactsRepo(c.env.ARTIFACTS, {
          repoName,
          threadId,
          files: encodedFiles,
          insertNow,
        });
        provisioned = true;
        remoteUrl = result.remoteUrl;
        headSha = result.headSha;

        const finalizeNow = Date.now();
        const { exportChanges, threadChanges } = await activateExportedRepoBatch(auth.db, {
          headSha: result.headSha,
          repoName,
          userId: auth.session.userId,
          threadId,
          contentSha256: nextHash,
          now: finalizeNow,
        });

        if (exportChanges !== 1 || threadChanges !== 1) {
          const { threadActive } = await cleanupFailedPrepareActivation(auth.db, {
            repoName,
            userId: auth.session.userId,
            threadId,
            now: finalizeNow,
          });
          await deleteArtifactsRepoBestEffort(c.env.ARTIFACTS, repoName);
          const threadMissing = !threadActive || (exportChanges === 1 && threadChanges !== 1);
          return jsonResponse<null>(
            requestId,
            errorEnvelope({
              requestId,
              statusCode: 404,
              responseCode: threadMissing ? "THREAD_NOT_FOUND" : "EXPORT_NOT_FOUND",
              message: threadMissing ? "Thread not found." : "Pending Git export not found.",
              retryable: false,
            }),
          );
        }

        cloneToken = result.cloneToken;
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
        await deletePendingExportRepo(auth.db, repoName, auth.session.userId);
        if (provisioned) {
          await deleteArtifactsRepoBestEffort(c.env.ARTIFACTS, repoName);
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
    const thread = await loadActiveThreadForExport(auth.db, threadId, auth.session.userId, now);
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

    const pendingExport = await findPendingExportRepo(auth.db, {
      repoName,
      userId: auth.session.userId,
      threadId,
      contentSha256,
      now,
    });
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

    const { exportChanges, threadChanges } = await activateExportedRepoBatch(auth.db, {
      headSha,
      repoName,
      userId: auth.session.userId,
      threadId,
      contentSha256,
      now,
    });

    if (exportChanges !== 1) {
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

    if (threadChanges !== 1) {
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
