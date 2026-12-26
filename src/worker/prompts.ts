import { escapeXmlText } from "./security.js";

export interface PromptRecord {
  readonly slug: string;
  readonly contentMd: string;
  readonly allowedVars: readonly string[];
  readonly versionId: string;
}

const PLACEHOLDER_RE = /\{\{([a-zA-Z0-9_]+)\}\}/g;

/**
 * Renders a Markdown/XML prompt template using strictly allow-listed variables.
 * Substituted values are XML-escaped to prevent breaking tag boundaries.
 *
 * Example:
 * ```ts
 * renderPromptTemplate("<context>{{node}}</context>", { node: "a<b" }, ["node"]);
 * ```
 */
export function renderPromptTemplate(
  template: string,
  variables: Readonly<Record<string, string | undefined>>,
  allowedVars: readonly string[],
): string {
  const allowSet = new Set<string>(allowedVars);
  return template.replace(PLACEHOLDER_RE, (fullMatch: string, key: string) => {
    if (!allowSet.has(key)) {
      return fullMatch;
    }
    const rawValue = variables[key];
    return rawValue === undefined ? "" : escapeXmlText(rawValue);
  });
}

function parseAllowedVars(rawJson: string): string[] {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

/**
 * Fetches the active published version of a prompt from D1 by slug.
 *
 * Example:
 * ```ts
 * const prompt = await fetchActivePrompt(env.DB, "chat.system");
 * ```
 */
export async function fetchActivePrompt(
  db: D1Database,
  slug: string,
): Promise<PromptRecord | null> {
  const row = await db
    .prepare(
      `SELECT p.slug, p.allowed_vars_json, pv.id AS version_id, pv.content_md
       FROM prompts p
       JOIN prompt_versions pv ON pv.id = p.active_version_id
       WHERE p.slug = ?1 AND pv.status = 'published'
       LIMIT 1`,
    )
    .bind(slug)
    .first<{
      slug: string;
      allowed_vars_json: string;
      version_id: string;
      content_md: string;
    }>();

  if (row === null) {
    return null;
  }

  return {
    slug: row.slug,
    contentMd: row.content_md,
    allowedVars: parseAllowedVars(row.allowed_vars_json),
    versionId: row.version_id,
  };
}
