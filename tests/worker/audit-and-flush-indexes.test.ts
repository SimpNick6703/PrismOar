import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { createSqliteD1Harness } from "./helpers/sqlite-d1";

const MIGRATION_FILES: readonly string[] = [
  "migrations/0001_init.sql",
  "migrations/0002_seed_config.sql",
  "migrations/0003_fts5_external_content_and_indexes.sql",
  "migrations/0004_doc_intel_jobs.sql",
  "migrations/0005_messages_uncompacted_partial_index.sql",
  "migrations/0006_audit_and_synced_flush_indexes.sql",
];

interface QueryPlanCheck {
  readonly name: string;
  readonly expectedIndex: string;
  readonly sql: string;
  readonly params: ReadonlyArray<string | number>;
}

const TARGET_QUERIES: readonly QueryPlanCheck[] = [
  {
    name: "queryAuditLogs(scope='user')",
    expectedIndex: "idx_audit_scope_actor_created",
    sql: `SELECT id, scope, actor_user_id, actor_role, actor_display,
                 action, resource_type, resource_id, summary, diff_json, request_id, created_at
          FROM audit_logs
          WHERE scope = 'user' AND actor_user_id = ?1
          ORDER BY created_at DESC
          LIMIT ?2`,
    params: ["usr_1", 50],
  },
  {
    name: "flushAgedSyncedRows(request_logs)",
    expectedIndex: "idx_req_logs_synced_created",
    sql: `DELETE FROM request_logs
          WHERE request_id IN (
            SELECT request_id FROM request_logs
            WHERE created_at < ?1 AND synced_seq IS NOT NULL AND synced_seq <= ?2
            LIMIT ?3
          )`,
    params: [1_700_000_000_000, 100, 500],
  },
  {
    name: "flushAgedSyncedRows(telemetry_events)",
    expectedIndex: "idx_telemetry_events_synced_created",
    sql: `DELETE FROM telemetry_events
          WHERE id IN (
            SELECT id FROM telemetry_events
            WHERE created_at < ?1 AND synced_seq IS NOT NULL AND synced_seq <= ?2
            LIMIT ?3
          )`,
    params: [1_700_000_000_000, 100, 500],
  },
  {
    name: "flushAgedSyncedRows(audit_logs)",
    expectedIndex: "idx_audit_logs_synced_created",
    sql: `DELETE FROM audit_logs
          WHERE id IN (
            SELECT id FROM audit_logs
            WHERE created_at < ?1 AND synced_seq IS NOT NULL AND synced_seq <= ?2
            LIMIT ?3
          )`,
    params: [1_700_000_000_000, 100, 500],
  },
  {
    name: "flushAgedSyncedRows(threads, sync enabled)",
    expectedIndex: "idx_threads_synced_expiry",
    sql: `DELETE FROM threads
          WHERE id IN (
            SELECT id FROM threads
            WHERE expires_at <= ?1 AND synced_seq IS NOT NULL AND synced_seq <= ?2
            ORDER BY expires_at ASC
            LIMIT ?3
          )`,
    params: [1_700_000_000_000, 100, 100],
  },
];

function explainQueryPlan(
  sqlite: DatabaseSync,
  sql: string,
  params: ReadonlyArray<string | number>,
): string {
  const rows = sqlite
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...params) as Array<{ detail: string }>;
  return rows.map((row) => row.detail).join(" | ");
}

function listIndexNames(sqlite: DatabaseSync): Set<string> {
  const rows = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
    .all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

describe("migration 0006 audit and synced flush indexes", () => {
  it("uses all five new indexes without SCAN or USE TEMP B-TREE and drops idx_audit_actor_created", () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      for (const file of MIGRATION_FILES) {
        sqlite.exec(readFileSync(resolve(process.cwd(), file), "utf8"));
      }
      // Verify idempotent re-application of migration 0006.
      sqlite.exec(
        readFileSync(
          resolve(process.cwd(), "migrations/0006_audit_and_synced_flush_indexes.sql"),
          "utf8",
        ),
      );

      const indexes = listIndexNames(sqlite);
      expect(indexes.has("idx_audit_actor_created")).toBe(false);

      for (const expected of [
        "idx_audit_scope_actor_created",
        "idx_req_logs_synced_created",
        "idx_telemetry_events_synced_created",
        "idx_audit_logs_synced_created",
        "idx_threads_synced_expiry",
        "idx_audit_scope_created",
        "idx_threads_expiry",
        "idx_req_logs_created",
        "idx_telemetry_events_created",
        "idx_audit_logs_created",
      ]) {
        expect(indexes.has(expected), expected).toBe(true);
      }

      for (const check of TARGET_QUERIES) {
        const plan = explainQueryPlan(sqlite, check.sql, check.params);
        expect(plan, check.name).toContain(`USING INDEX ${check.expectedIndex}`);
        expect(plan, check.name).not.toContain("SCAN ");
        expect(plan, check.name).not.toContain("USE TEMP B-TREE");
      }

      // Preserved non-partial index plans remain intact.
      const adminAuditPlan = explainQueryPlan(
        sqlite,
        `SELECT id, scope, actor_user_id, actor_role, actor_display,
                action, resource_type, resource_id, summary, diff_json, request_id, created_at
         FROM audit_logs
         WHERE scope = 'admin'
         ORDER BY created_at DESC
         LIMIT ?1`,
        [50],
      );
      expect(adminAuditPlan).toContain("USING INDEX idx_audit_scope_created");
      expect(adminAuditPlan).not.toContain("SCAN ");
      expect(adminAuditPlan).not.toContain("USE TEMP B-TREE");

      const disabledSyncThreadsPlan = explainQueryPlan(
        sqlite,
        `DELETE FROM threads
         WHERE id IN (
           SELECT id FROM threads
           WHERE expires_at <= ?1
           ORDER BY expires_at ASC
           LIMIT ?2
         )`,
        [1_700_000_000_000, 100],
      );
      expect(disabledSyncThreadsPlan).toContain("USING INDEX idx_threads_expiry");
      expect(disabledSyncThreadsPlan).not.toContain("SCAN ");
      expect(disabledSyncThreadsPlan).not.toContain("USE TEMP B-TREE");

      // Regression check: dropping each new index degrades its query plan away from the new index.
      for (const check of TARGET_QUERIES) {
        sqlite.exec(`DROP INDEX ${check.expectedIndex};`);
        const degradedPlan = explainQueryPlan(sqlite, check.sql, check.params);
        expect(degradedPlan, check.name).not.toContain(check.expectedIndex);
      }
    } finally {
      sqlite.close();
    }
  });

  it("applies migration 0006 inside createSqliteD1Harness", () => {
    const harness = createSqliteD1Harness();
    try {
      const indexes = listIndexNames(harness.sqlite);
      expect(indexes.has("idx_audit_actor_created")).toBe(false);
      expect(indexes.has("idx_audit_scope_actor_created")).toBe(true);
      expect(indexes.has("idx_req_logs_synced_created")).toBe(true);
      expect(indexes.has("idx_telemetry_events_synced_created")).toBe(true);
      expect(indexes.has("idx_audit_logs_synced_created")).toBe(true);
      expect(indexes.has("idx_threads_synced_expiry")).toBe(true);
    } finally {
      harness.close();
    }
  });
});
