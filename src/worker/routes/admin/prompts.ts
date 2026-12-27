import type { Hono } from "hono";
import { errorEnvelope, okEnvelope } from "../../../shared/api-envelope.js";
import { asTrimmedString } from "../../../shared/runtime-guards.js";
import { writeAuditLog } from "../../audit.js";
import { sha256Hex } from "../../crypto.js";
import type { AppEnv } from "../../env.js";
import {
  jsonResponse,
  readBoundedJsonRecord,
  requireAdmin,
  requireCsrf,
  type AppContext,
  type AppVariables,
} from "../../http-utils.js";

interface PromptVersionDbRow {
  readonly id: string;
  readonly version_number: number;
  readonly content_md: string;
  readonly content_sha256: string;
  readonly change_summary: string | null;
  readonly status: string;
  readonly created_by: string | null;
  readonly created_at: number;
}

/**
 * Registers Admin Console prompt management routes.
 */
export function registerAdminPromptRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: AppVariables }>,
): void {
  app.get("/api/admin/prompts", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireAdmin(c);
    if (!auth.ok) {
      return auth.response;
    }
    const rows = await auth.db
      .prepare(
        `SELECT slug, title, description, active_version_id, allowed_vars_json, updated_by, updated_at
         FROM prompts ORDER BY slug ASC LIMIT 100`,
      )
      .all<{
        slug: string;
        title: string;
        description: string | null;
        active_version_id: string | null;
        allowed_vars_json: string;
        updated_by: string | null;
        updated_at: number;
      }>();
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: rows.results ?? [],
        message: "Prompts loaded.",
      }),
    );
  });

  app.get("/api/admin/prompts/:slug", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireAdmin(c);
    if (!auth.ok) {
      return auth.response;
    }
    const slug = c.req.param("slug") ?? "";
    const prompt = await auth.db
      .prepare(`SELECT slug, title, description, active_version_id, allowed_vars_json FROM prompts WHERE slug = ?1`)
      .bind(slug)
      .first<{
        slug: string;
        title: string;
        description: string | null;
        active_version_id: string | null;
        allowed_vars_json: string;
      }>();
    if (prompt === null) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 404,
          responseCode: "PROMPT_NOT_FOUND",
          message: "Prompt not found.",
          retryable: false,
        }),
      );
    }
    const versions = await auth.db
      .prepare(
        `SELECT id, version_number, content_md, content_sha256, change_summary, status, created_by, created_at
         FROM prompt_versions WHERE prompt_slug = ?1 ORDER BY version_number DESC LIMIT 25`,
      )
      .bind(slug)
      .all<PromptVersionDbRow>();
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { prompt, versions: versions.results ?? [] },
        message: "Prompt versions loaded.",
      }),
    );
  });

  app.post("/api/admin/prompts/:slug/versions", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireAdmin(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    const slug = c.req.param("slug") ?? "";
    const parsed = await readBoundedJsonRecord(c, 128 * 1024);
    if (!parsed.ok) {
      return parsed.response;
    }
    const body = parsed.data;
    const contentMd = typeof body?.["contentMd"] === "string" ? body["contentMd"] : "";
    const changeSummary = asTrimmedString(body?.["changeSummary"]) || "Updated prompt version";
    const publish = body?.["publish"] !== false;
    if (contentMd.trim().length === 0 || contentMd.length > 64_000) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_PROMPT",
          message:
            contentMd.length > 64_000
              ? "contentMd must not exceed 64000 characters."
              : "contentMd is required.",
          retryable: false,
        }),
      );
    }
    const existingPrompt = await auth.db
      .prepare(`SELECT slug FROM prompts WHERE slug = ?1 LIMIT 1`)
      .bind(slug)
      .first<{ slug: string }>();
    if (existingPrompt === null) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 404,
          responseCode: "PROMPT_NOT_FOUND",
          message: "Prompt not found.",
          retryable: false,
        }),
      );
    }
    const latest = await auth.db
      .prepare(`SELECT COALESCE(MAX(version_number), 0) AS max_v FROM prompt_versions WHERE prompt_slug = ?1`)
      .bind(slug)
      .first<{ max_v: number }>();
    const nextVersion = (latest?.max_v ?? 0) + 1;
    const versionId = `pv_${crypto.randomUUID()}`;
    const sha = await sha256Hex(contentMd);
    const now = Date.now();
    const stmts: D1PreparedStatement[] = [];
    if (publish) {
      stmts.push(
        auth.db
          .prepare(
            `UPDATE prompt_versions
             SET status = 'archived'
             WHERE prompt_slug = ?1 AND status = 'published'`,
          )
          .bind(slug),
      );
    }
    stmts.push(
      auth.db
        .prepare(
          `INSERT INTO prompt_versions (id, prompt_slug, version_number, content_md, content_sha256, change_summary, status, created_by, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
        )
        .bind(versionId, slug, nextVersion, contentMd, sha, changeSummary, publish ? "published" : "draft", auth.session.userId, now),
    );
    if (publish) {
      stmts.push(
        auth.db
          .prepare(`UPDATE prompts SET active_version_id = ?1, updated_by = ?2, updated_at = ?3 WHERE slug = ?4`)
          .bind(versionId, auth.session.userId, now, slug),
      );
    }
    await auth.db.batch(stmts);
    await writeAuditLog(auth.db, {
      scope: "admin",
      actorUserId: auth.session.userId,
      actorRole: "admin",
      actorDisplay: auth.session.displayName,
      action: publish ? "prompt.publish" : "prompt.draft",
      resourceType: "prompt",
      resourceId: slug,
      summary: `${publish ? "Published" : "Drafted"} v${nextVersion} of ${slug}.`,
      diff: { versionNumber: nextVersion, changeSummary },
      requestId,
      nowMs: now,
    });
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        statusCode: 201,
        data: { id: versionId, versionNumber: nextVersion, published: publish },
        message: "Prompt version saved.",
      }),
    );
  });
}
