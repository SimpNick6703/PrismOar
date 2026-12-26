export interface AdminIdentityRef {
  readonly provider: string;
  readonly providerUserId: string;
}

export const INITIAL_ADMINS_SEEDED_KEY = "auth.initial_admins_seeded";

const seededAdminsByDb = new WeakMap<D1Database, Map<string, Promise<void>>>();

/**
 * Parses comma-separated "<provider>:<provider_user_id>" admin bootstrap entries.
 *
 * Example:
 * ```ts
 * parseInitialAdminIdentities("discord:12345, github:67890");
 * ```
 */
export function parseInitialAdminIdentities(raw: string | undefined): readonly AdminIdentityRef[] {
  if (raw === undefined || raw.trim().length === 0) {
    return [];
  }
  const out: AdminIdentityRef[] = [];
  for (const item of raw.split(",")) {
    const trimmed = item.trim();
    const colon = trimmed.indexOf(":");
    if (colon <= 0 || colon === trimmed.length - 1) {
      continue;
    }
    const provider = trimmed.slice(0, colon).trim().toLowerCase();
    const providerUserId = trimmed.slice(colon + 1).trim();
    if (/^[a-z0-9-]+$/.test(provider) && /^[A-Za-z0-9_-]+$/.test(providerUserId)) {
      out.push({ provider, providerUserId });
    }
  }
  return out;
}

/**
 * Seeds INITIAL_ADMIN_IDENTITIES into D1 admin_allowlist at most once during initial bootstrap,
 * memoized per D1Database instance and normalized admin list for the lifetime of the isolate.
 *
 * Example:
 * ```ts
 * await seedInitialAdmins(db, env.INITIAL_ADMIN_IDENTITIES);
 * ```
 */
export async function seedInitialAdmins(
  db: D1Database,
  rawAdmins: string | undefined,
): Promise<void> {
  const admins = parseInitialAdminIdentities(rawAdmins);
  if (admins.length === 0) {
    return;
  }
  const cacheKey = admins
    .map((entry) => `${entry.provider}:${entry.providerUserId}`)
    .join(",");
  let byKey = seededAdminsByDb.get(db);
  if (byKey === undefined) {
    byKey = new Map<string, Promise<void>>();
    seededAdminsByDb.set(db, byKey);
  }
  const existingPromise = byKey.get(cacheKey);
  if (existingPromise !== undefined) {
    return existingPromise;
  }
  const seedPromise: Promise<void> = (async () => {
    const sentinel = await db
      .prepare(`SELECT key FROM app_settings WHERE key = ?1 LIMIT 1`)
      .bind(INITIAL_ADMINS_SEEDED_KEY)
      .first<{ key: string }>();
    if (sentinel !== null) {
      return;
    }

    const existing = await db
      .prepare(`SELECT COUNT(*) AS cnt FROM admin_allowlist`)
      .first<{ cnt: number }>();
    const now = Date.now();
    if ((existing?.cnt ?? 0) > 0) {
      await db
        .prepare(
          `INSERT OR IGNORE INTO app_settings (key, value_json, description, updated_by, updated_at)
           VALUES (?1, 'true', 'Marks one-time INITIAL_ADMIN_IDENTITIES bootstrap complete.', 'env', ?2)`,
        )
        .bind(INITIAL_ADMINS_SEEDED_KEY, now)
        .run();
      return;
    }

    const stmts: D1PreparedStatement[] = admins.map((entry) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO admin_allowlist (provider, provider_user_id, note, added_by, created_at)
           SELECT ?1, ?2, 'bootstrap', 'env', ?3
           WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE key = ?4)`,
        )
        .bind(entry.provider, entry.providerUserId, now, INITIAL_ADMINS_SEEDED_KEY),
    );
    stmts.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO app_settings (key, value_json, description, updated_by, updated_at)
           VALUES (?1, 'true', 'Marks one-time INITIAL_ADMIN_IDENTITIES bootstrap complete.', 'env', ?2)`,
        )
        .bind(INITIAL_ADMINS_SEEDED_KEY, now),
    );
    await db.batch(stmts);
  })().catch((err: unknown) => {
    if (byKey.get(cacheKey) === seedPromise) {
      byKey.delete(cacheKey);
    }
    throw err;
  });
  byKey.set(cacheKey, seedPromise);
  return seedPromise;
}
