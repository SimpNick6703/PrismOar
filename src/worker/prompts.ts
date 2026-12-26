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

export interface ActivePromptRow {
  readonly slug: string;
  readonly allowed_vars_json: string;
  readonly version_id: string;
  readonly content_md: string;
}

/**
 * Maps raw D1 prompt rows into a slug-keyed Map of PromptRecord objects.
 */
export function parsePromptRows(rows: readonly ActivePromptRow[]): Map<string, PromptRecord> {
  const out = new Map<string, PromptRecord>();
  for (const row of rows) {
    out.set(row.slug, {
      slug: row.slug,
      contentMd: row.content_md,
      allowedVars: parseAllowedVars(row.allowed_vars_json),
      versionId: row.version_id,
    });
  }
  return out;
}

/**
 * Builds a single parameterized D1PreparedStatement to load multiple active published prompts.
 */
export function buildActivePromptsStatement(
  db: D1Database,
  slugs: readonly string[],
): D1PreparedStatement | null {
  const uniqueSlugs = Array.from(new Set(slugs.filter((slug) => slug.length > 0)));
  if (uniqueSlugs.length === 0) {
    return null;
  }
  const placeholders = uniqueSlugs.map((_, index) => `?${index + 1}`).join(", ");
  const limitParam = uniqueSlugs.length + 1;
  return db
    .prepare(
      `SELECT p.slug, p.allowed_vars_json, pv.id AS version_id, pv.content_md
       FROM prompts p
       JOIN prompt_versions pv ON pv.id = p.active_version_id
       WHERE p.slug IN (${placeholders}) AND pv.status = 'published'
       LIMIT ?${limitParam}`,
    )
    .bind(...uniqueSlugs, uniqueSlugs.length);
}

/**
 * Fetches multiple active published prompts from D1 in a single query.
 */
export async function fetchActivePrompts(
  db: D1Database,
  slugs: readonly string[],
): Promise<Map<string, PromptRecord>> {
  const stmt = buildActivePromptsStatement(db, slugs);
  if (stmt === null) {
    return new Map<string, PromptRecord>();
  }
  const rows = await stmt.all<ActivePromptRow>();
  return parsePromptRows(rows.results ?? []);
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
    .first<ActivePromptRow>();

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
