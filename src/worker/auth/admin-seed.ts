export interface AdminIdentityRef {
  readonly provider: string;
  readonly providerUserId: string;
}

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
 * Seeds INITIAL_ADMIN_IDENTITIES into D1 admin_allowlist idempotently.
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
  const now = Date.now();
  const stmts = admins.map((entry) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO admin_allowlist (provider, provider_user_id, note, added_by, created_at)
         VALUES (?, ?, 'bootstrap', 'env', ?)`,
      )
      .bind(entry.provider, entry.providerUserId, now),
  );
  await db.batch(stmts);
}
