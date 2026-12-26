import { redactObject } from "./security.js";

export interface AuditLogInput {
  readonly scope: "admin" | "user";
  readonly actorUserId: string;
  readonly actorRole: "admin" | "user" | "service";
  readonly actorDisplay: string;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId?: string | undefined;
  readonly summary: string;
  readonly diff?: Readonly<Record<string, unknown>> | undefined;
  readonly requestId?: string | undefined;
  readonly nowMs?: number | undefined;
}

export interface AuditLogEntry {
  readonly id: string;
  readonly scope: "admin" | "user";
  readonly actorUserId: string;
  readonly actorRole: string;
  readonly actorDisplay: string;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId: string | null;
  readonly summary: string;
  readonly diff: Record<string, unknown> | null;
  readonly requestId: string | null;
  readonly createdAt: number;
}

/**
 * Appends a redacted record to the immutable audit_logs table.
 */
export async function writeAuditLog(db: D1Database, input: AuditLogInput): Promise<void> {
  const id = `aud_${crypto.randomUUID()}`;
  const diffJson = input.diff !== undefined ? JSON.stringify(redactObject(input.diff)) : null;
  await db
    .prepare(
      `INSERT INTO audit_logs (
        id, scope, actor_user_id, actor_role, actor_display,
        action, resource_type, resource_id, summary, diff_json, request_id, created_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
    )
    .bind(
      id,
      input.scope,
      input.actorUserId,
      input.actorRole,
      input.actorDisplay,
      input.action,
      input.resourceType,
      input.resourceId ?? null,
      input.summary,
      diffJson,
      input.requestId ?? null,
      input.nowMs ?? Date.now(),
    )
    .run();
}

function parseDiffJson(raw: string | null): Record<string, unknown> | null {
  if (raw === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Queries audit_logs strictly scoped by role (all admin logs vs own user logs).
 */
export async function queryAuditLogs(
  db: D1Database,
  options: { readonly scope: "admin" | "user"; readonly actorUserId?: string | undefined; readonly limit?: number | undefined },
): Promise<AuditLogEntry[]> {
  const safeLimit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 50)));
  const stmt =
    options.scope === "admin"
      ? db
          .prepare(
            `SELECT id, scope, actor_user_id, actor_role, actor_display,
                    action, resource_type, resource_id, summary, diff_json, request_id, created_at
             FROM audit_logs
             WHERE scope = 'admin'
             ORDER BY created_at DESC
             LIMIT ?1`,
          )
          .bind(safeLimit)
      : db
          .prepare(
            `SELECT id, scope, actor_user_id, actor_role, actor_display,
                    action, resource_type, resource_id, summary, diff_json, request_id, created_at
             FROM audit_logs
             WHERE scope = 'user' AND actor_user_id = ?1
             ORDER BY created_at DESC
             LIMIT ?2`,
          )
          .bind(options.actorUserId ?? "", safeLimit);

  const res = await stmt.all<{
    id: string;
    scope: "admin" | "user";
    actor_user_id: string;
    actor_role: string;
    actor_display: string;
    action: string;
    resource_type: string;
    resource_id: string | null;
    summary: string;
    diff_json: string | null;
    request_id: string | null;
    created_at: number;
  }>();

  return (res.results ?? []).map((row) => ({
    id: row.id,
    scope: row.scope,
    actorUserId: row.actor_user_id,
    actorRole: row.actor_role,
    actorDisplay: row.actor_display,
    action: row.action,
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    summary: row.summary,
    diff: parseDiffJson(row.diff_json),
    requestId: row.request_id,
    createdAt: row.created_at,
  }));
}
