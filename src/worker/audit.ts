import {
  parseFiniteNumber,
  parseRecord,
  parseString,
} from "../shared/runtime-guards.js";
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

export interface AuditLogQueryOptions {
  readonly scope: "admin" | "user";
  readonly actorUserId?: string | undefined;
  readonly limit?: number | undefined;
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

function buildAuditLogBindings(input: AuditLogInput): readonly unknown[] {
  const id = `aud_${crypto.randomUUID()}`;
  const diffJson = input.diff !== undefined ? JSON.stringify(redactObject(input.diff)) : null;
  return [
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
  ];
}

/**
 * Prepares an unconditional INSERT INTO audit_logs statement for use in db.batch().
 */
export function buildAuditLogStatement(
  db: D1Database,
  input: AuditLogInput,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO audit_logs (
        id, scope, actor_user_id, actor_role, actor_display,
        action, resource_type, resource_id, summary, diff_json, request_id, created_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
    )
    .bind(...buildAuditLogBindings(input));
}

/**
 * Prepares a conditional INSERT INTO audit_logs statement that inserts only when
 * the immediately preceding DML statement in the same db.batch() modified at least one row.
 */
export function buildConditionalAuditLogStatement(
  db: D1Database,
  input: AuditLogInput,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO audit_logs (
        id, scope, actor_user_id, actor_role, actor_display,
        action, resource_type, resource_id, summary, diff_json, request_id, created_at
      )
      SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12
      WHERE changes() > 0`,
    )
    .bind(...buildAuditLogBindings(input));
}

/**
 * Appends a redacted record to the immutable audit_logs table.
 */
export async function writeAuditLog(db: D1Database, input: AuditLogInput): Promise<void> {
  await buildAuditLogStatement(db, input).run();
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

function parseNullableStringField(value: unknown): string | null | undefined {
  if (value === null || value === undefined) {
    return null;
  }
  const str = parseString(value);
  return str === null ? undefined : str;
}

/**
 * Runtime parser for audit_logs rows returned by D1 queries and db.batch().
 */
export function parseAuditLogRow(value: unknown): AuditLogEntry | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const scopeRaw = parseString(rec["scope"]);
  const actorUserId = parseString(rec["actor_user_id"]);
  const actorRole = parseString(rec["actor_role"]);
  const actorDisplay = parseString(rec["actor_display"]);
  const action = parseString(rec["action"]);
  const resourceType = parseString(rec["resource_type"]);
  const resourceId = parseNullableStringField(rec["resource_id"]);
  const summary = parseString(rec["summary"]);
  const diffJson = parseNullableStringField(rec["diff_json"]);
  const requestId = parseNullableStringField(rec["request_id"]);
  const createdAt = parseFiniteNumber(rec["created_at"]);
  if (
    id === null ||
    (scopeRaw !== "admin" && scopeRaw !== "user") ||
    actorUserId === null ||
    actorRole === null ||
    actorDisplay === null ||
    action === null ||
    resourceType === null ||
    resourceId === undefined ||
    summary === null ||
    diffJson === undefined ||
    requestId === undefined ||
    createdAt === null
  ) {
    return null;
  }
  return {
    id,
    scope: scopeRaw,
    actorUserId,
    actorRole,
    actorDisplay,
    action,
    resourceType,
    resourceId,
    summary,
    diff: parseDiffJson(diffJson),
    requestId,
    createdAt,
  };
}

/**
 * Builds a bounded, role-scoped SELECT statement over audit_logs for standalone or db.batch() use.
 */
export function buildAuditLogQueryStatement(
  db: D1Database,
  options: AuditLogQueryOptions,
): D1PreparedStatement {
  const safeLimit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 50)));
  if (options.scope === "admin") {
    return db
      .prepare(
        `SELECT id, scope, actor_user_id, actor_role, actor_display,
                action, resource_type, resource_id, summary, diff_json, request_id, created_at
         FROM audit_logs
         WHERE scope = 'admin'
         ORDER BY created_at DESC
         LIMIT ?1`,
      )
      .bind(safeLimit);
  }
  return db
    .prepare(
      `SELECT id, scope, actor_user_id, actor_role, actor_display,
              action, resource_type, resource_id, summary, diff_json, request_id, created_at
       FROM audit_logs
       WHERE scope = 'user' AND actor_user_id = ?1
       ORDER BY created_at DESC
       LIMIT ?2`,
    )
    .bind(options.actorUserId ?? "", safeLimit);
}

/**
 * Queries audit_logs strictly scoped by role (all admin logs vs own user logs).
 */
export async function queryAuditLogs(
  db: D1Database,
  options: AuditLogQueryOptions,
): Promise<AuditLogEntry[]> {
  const res = await buildAuditLogQueryStatement(db, options).all<unknown>();
  const entries: AuditLogEntry[] = [];
  for (const rawRow of res.results ?? []) {
    const parsed = parseAuditLogRow(rawRow);
    if (parsed !== null) {
      entries.push(parsed);
    }
  }
  return entries;
}
