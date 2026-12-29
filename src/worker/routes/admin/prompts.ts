import type { Hono } from "hono";
import { errorEnvelope, okEnvelope } from "../../../shared/api-envelope.js";
import {
  asTrimmedString,
  isNullableString,
  parseFiniteNumber,
  parseRecord,
  parseString,
} from "../../../shared/runtime-guards.js";
import { sha256Hex } from "../../crypto.js";
import { readBatchRows } from "../../d1-rows.js";
import type { AppEnv } from "../../env.js";
import {
  jsonResponse,
  readBoundedJsonRecord,
  requireAdmin,
  requireCsrf,
  type AppContext,
  type AppVariables,
} from "../../http-utils.js";
import { redactString } from "../../security.js";

interface PromptDetailDbRow {
  readonly slug: string;
  readonly title: string;
  readonly description: string | null;
  readonly active_version_id: string | null;
  readonly allowed_vars_json: string;
}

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

const MAX_PROMPT_VERSION_ATTEMPTS = 3;

function parsePromptDetailRow(value: unknown): PromptDetailDbRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const slug = parseString(rec["slug"]);
  const title = parseString(rec["title"]);
  const description = rec["description"];
  const activeVersionId = rec["active_version_id"];
  const allowedVarsJson = parseString(rec["allowed_vars_json"]);
  if (
    slug === null ||
    title === null ||
    !isNullableString(description) ||
    !isNullableString(activeVersionId) ||
    allowedVarsJson === null
  ) {
    return null;
  }
  return {
    slug,
    title,
    description,
    active_version_id: activeVersionId,
    allowed_vars_json: allowedVarsJson,
  };
}

function parsePromptVersionRow(value: unknown): PromptVersionDbRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const versionNumber = parseFiniteNumber(rec["version_number"]);
  const contentMd = parseString(rec["content_md"]);
  const contentSha256 = parseString(rec["content_sha256"]);
  const changeSummary = rec["change_summary"];
  const status = parseString(rec["status"]);
  const createdBy = rec["created_by"];
  const createdAt = parseFiniteNumber(rec["created_at"]);
  if (
    id === null ||
    versionNumber === null ||
    contentMd === null ||
    contentSha256 === null ||
    !isNullableString(changeSummary) ||
    status === null ||
    !isNullableString(createdBy) ||
    createdAt === null
  ) {
    return null;
  }
  return {
    id,
    version_number: versionNumber,
    content_md: contentMd,
    content_sha256: contentSha256,
    change_summary: changeSummary,
    status,
    created_by: createdBy,
    created_at: createdAt,
  };
}

function parseVersionNumberRow(value: unknown): { readonly version_number: number } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const versionNumber = parseFiniteNumber(rec["version_number"]);
  if (versionNumber === null) return null;
  return { version_number: versionNumber };
}

function isUniqueConstraintError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /UNIQUE constraint failed|SQLITE_CONSTRAINT_UNIQUE/i.test(message);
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
    const [promptRes, versionsRes] = await auth.db.batch([
      auth.db
        .prepare(
          `SELECT slug, title, description, active_version_id, allowed_vars_json
           FROM prompts WHERE slug = ?1 LIMIT 1`,
        )
        .bind(slug),
      auth.db
        .prepare(
          `SELECT id, version_number, content_md, content_sha256, change_summary, status, created_by, created_at
           FROM prompt_versions WHERE prompt_slug = ?1 ORDER BY version_number DESC LIMIT 25`,
        )
        .bind(slug),
    ]);
    const prompt = readBatchRows(promptRes, parsePromptDetailRow)[0] ?? null;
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
    const versions = readBatchRows(versionsRes, parsePromptVersionRow);
    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        data: { prompt, versions },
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
    const sha = await sha256Hex(contentMd);
    const redactedChangeSummary = redactString(changeSummary);
    let committedVersionId: string | null = null;
    let committedVersionNumber: number | null = null;

    for (let attempt = 1; attempt <= MAX_PROMPT_VERSION_ATTEMPTS; attempt += 1) {
      const versionId = `pv_${crypto.randomUUID()}`;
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
      const insertStmtIndex = stmts.length;
      stmts.push(
        auth.db
          .prepare(
            `INSERT INTO prompt_versions (
               id, prompt_slug, version_number, content_md, content_sha256, change_summary, status, created_by, created_at
             )
             SELECT ?1, ?2, COALESCE(MAX(version_number), 0) + 1, ?3, ?4, ?5, ?6, ?7, ?8
             FROM prompt_versions
             WHERE prompt_slug = ?2
             RETURNING version_number`,
          )
          .bind(
            versionId,
            slug,
            contentMd,
            sha,
            changeSummary,
            publish ? "published" : "draft",
            auth.session.userId,
            now,
          ),
      );
      if (publish) {
        stmts.push(
          auth.db
            .prepare(`UPDATE prompts SET active_version_id = ?1, updated_by = ?2, updated_at = ?3 WHERE slug = ?4`)
            .bind(versionId, auth.session.userId, now, slug),
        );
      }
      stmts.push(
        auth.db
          .prepare(
            `INSERT INTO audit_logs (
               id, scope, actor_user_id, actor_role, actor_display,
               action, resource_type, resource_id, summary, diff_json, request_id, created_at
             )
             SELECT
               ?1, ?2, ?3, ?4, ?5,
               ?6, ?7, ?8,
               ?9 || pv.version_number || ?10,
               json_object('versionNumber', pv.version_number, 'changeSummary', ?11),
               ?12, ?13
             FROM prompt_versions pv
             WHERE pv.id = ?14
             LIMIT 1`,
          )
          .bind(
            `aud_${crypto.randomUUID()}`,
            "admin",
            auth.session.userId,
            "admin",
            auth.session.displayName,
            publish ? "prompt.publish" : "prompt.draft",
            "prompt",
            slug,
            `${publish ? "Published" : "Drafted"} v`,
            ` of ${slug}.`,
            redactedChangeSummary,
            requestId,
            now,
            versionId,
          ),
      );
      try {
        const batchResults = await auth.db.batch(stmts);
        const insertedRow =
          readBatchRows(batchResults[insertStmtIndex], parseVersionNumberRow)[0] ?? null;
        if (insertedRow !== null) {
          committedVersionNumber = insertedRow.version_number;
        } else {
          const fallbackRow = await auth.db
            .prepare(`SELECT version_number FROM prompt_versions WHERE id = ?1 LIMIT 1`)
            .bind(versionId)
            .first<{ version_number: number }>();
          committedVersionNumber = fallbackRow?.version_number ?? 1;
        }
        committedVersionId = versionId;
        break;
      } catch (err: unknown) {
        if (!isUniqueConstraintError(err)) {
          throw err;
        }
        if (attempt === MAX_PROMPT_VERSION_ATTEMPTS) {
          return jsonResponse<null>(
            requestId,
            errorEnvelope({
              requestId,
              statusCode: 409,
              responseCode: "PROMPT_VERSION_CONFLICT",
              message: "Concurrent prompt version update conflicted. Please retry.",
              retryable: true,
            }),
          );
        }
      }
    }

    if (committedVersionId === null || committedVersionNumber === null) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 409,
          responseCode: "PROMPT_VERSION_CONFLICT",
          message: "Concurrent prompt version update conflicted. Please retry.",
          retryable: true,
        }),
      );
    }

    return jsonResponse(
      requestId,
      okEnvelope({
        requestId,
        statusCode: 201,
        data: { id: committedVersionId, versionNumber: committedVersionNumber, published: publish },
        message: "Prompt version saved.",
      }),
    );
  });
}
