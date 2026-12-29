/// <reference types="node" />
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

const INIT_SQL = readFileSync(
  resolve(process.cwd(), "migrations/0001_init.sql"),
  "utf8",
);
const DOC_INTEL_JOBS_SQL = readFileSync(
  resolve(process.cwd(), "migrations/0004_doc_intel_jobs.sql"),
  "utf8",
);
const MESSAGES_UNCOMPACTED_INDEX_SQL = readFileSync(
  resolve(process.cwd(), "migrations/0005_messages_uncompacted_partial_index.sql"),
  "utf8",
);
const AUDIT_AND_SYNCED_FLUSH_INDEXES_SQL = readFileSync(
  resolve(process.cwd(), "migrations/0006_audit_and_synced_flush_indexes.sql"),
  "utf8",
);
const USER_OTLP_DESTINATIONS_SQL = readFileSync(
  resolve(process.cwd(), "migrations/0007_user_otlp_destinations.sql"),
  "utf8",
);
const USER_OTLP_PREFERENCES_SQL = readFileSync(
  resolve(process.cwd(), "migrations/0008_user_otlp_preferences.sql"),
  "utf8",
);

export interface SqliteD1Harness {
  readonly sqlite: DatabaseSync;
  readonly db: D1Database;
  close(): void;
}

export interface SqliteD1Options {
  /** Optional async delay in ms before each SQL statement to exercise concurrent races. */
  readonly statementDelayMs?: number;
}

function toSqlInput(value: unknown): SQLInputValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint"
  ) {
    return value;
  }
  if (value instanceof Uint8Array) {
    return value;
  }
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }
  if (value === undefined) {
    return null;
  }
  return String(value);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

function buildMeta(changes: number, lastRowId: number): D1Meta & Record<string, unknown> {
  return {
    duration: 0,
    size_after: 0,
    rows_read: 0,
    rows_written: changes,
    last_row_id: lastRowId,
    changed_db: changes > 0,
    changes,
  };
}

class SqliteD1PreparedStatement implements D1PreparedStatement {
  readonly #sqlite: DatabaseSync;
  readonly #sql: string;
  readonly #params: readonly SQLInputValue[];
  readonly #delayMs: number;

  constructor(
    sqlite: DatabaseSync,
    sql: string,
    params: readonly SQLInputValue[] = [],
    delayMs = 0,
  ) {
    this.#sqlite = sqlite;
    this.#sql = sql;
    this.#params = params;
    this.#delayMs = delayMs;
  }

  bind(...values: unknown[]): D1PreparedStatement {
    return new SqliteD1PreparedStatement(
      this.#sqlite,
      this.#sql,
      values.map(toSqlInput),
      this.#delayMs,
    );
  }

  async first<T = unknown>(colName: string): Promise<T | null>;
  async first<T = Record<string, unknown>>(): Promise<T | null>;
  async first<T = unknown>(colName?: string): Promise<T | null> {
    if (this.#delayMs > 0) {
      await sleep(this.#delayMs);
    }
    const stmt = this.#sqlite.prepare(this.#sql);
    const row = stmt.get(...this.#params) as Record<string, unknown> | undefined;
    if (row === undefined) {
      return null;
    }
    if (colName !== undefined) {
      const value = row[colName];
      return (value === undefined ? null : value) as T | null;
    }
    return { ...row } as T;
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    if (this.#delayMs > 0) {
      await sleep(this.#delayMs);
    }
    return this.executeSync<T>();
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    if (this.#delayMs > 0) {
      await sleep(this.#delayMs);
    }
    const stmt = this.#sqlite.prepare(this.#sql);
    const rows = stmt.all(...this.#params) as Record<string, unknown>[];
    return {
      results: rows.map((row) => ({ ...row }) as T),
      success: true,
      meta: buildMeta(0, 0),
    };
  }

  async raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  async raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  async raw<T = unknown[]>(options?: {
    columnNames?: boolean;
  }): Promise<T[] | [string[], ...T[]]> {
    if (this.#delayMs > 0) {
      await sleep(this.#delayMs);
    }
    const stmt = this.#sqlite.prepare(this.#sql);
    const rows = stmt.all(...this.#params) as Record<string, unknown>[];
    const firstRow = rows[0];
    const columns = firstRow !== undefined ? Object.keys(firstRow) : [];
    const values = rows.map((row) => columns.map((col) => row[col]) as T);
    if (options?.columnNames === true) {
      return [columns, ...values];
    }
    return values;
  }

  executeSync<T = Record<string, unknown>>(): D1Result<T> {
    const stmt = this.#sqlite.prepare(this.#sql);
    const trimmed = this.#sql.trimStart().toUpperCase();
    const returnsRows =
      trimmed.startsWith("SELECT") ||
      trimmed.startsWith("PRAGMA") ||
      /\bRETURNING\b/i.test(this.#sql);
    if (returnsRows) {
      const rows = stmt.all(...this.#params) as Record<string, unknown>[];
      return {
        results: rows.map((row) => ({ ...row }) as T),
        success: true,
        meta: buildMeta(rows.length, 0),
      };
    }
    const info = stmt.run(...this.#params);
    return {
      results: [],
      success: true,
      meta: buildMeta(Number(info.changes), Number(info.lastInsertRowid)),
    };
  }
}

/**
 * Creates an in-memory SQLite database initialized with migrations/0001_init.sql
 * and wrapped in a D1Database-compatible interface for Worker route tests.
 */
export function createSqliteD1Harness(options: SqliteD1Options = {}): SqliteD1Harness {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  sqlite.exec(INIT_SQL);
  sqlite.exec(DOC_INTEL_JOBS_SQL);
  sqlite.exec(MESSAGES_UNCOMPACTED_INDEX_SQL);
  sqlite.exec(AUDIT_AND_SYNCED_FLUSH_INDEXES_SQL);
  sqlite.exec(USER_OTLP_DESTINATIONS_SQL);
  sqlite.exec(USER_OTLP_PREFERENCES_SQL);
  const delayMs = options.statementDelayMs ?? 0;

  const db = {
    prepare(query: string): D1PreparedStatement {
      return new SqliteD1PreparedStatement(sqlite, query, [], delayMs);
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      if (delayMs > 0) {
        await sleep(delayMs);
      }
      sqlite.exec("BEGIN");
      try {
        const results: D1Result<T>[] = [];
        for (const stmt of statements) {
          if (!(stmt instanceof SqliteD1PreparedStatement)) {
            throw new Error("Unsupported D1PreparedStatement in SQLite test harness.");
          }
          results.push(stmt.executeSync<T>());
        }
        sqlite.exec("COMMIT");
        return results;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
    async exec(query: string): Promise<D1ExecResult> {
      sqlite.exec(query);
      return { count: 1, duration: 0 };
    },
    withSession(): D1DatabaseSession {
      throw new Error("withSession is not implemented in SQLite test harness.");
    },
    async dump(): Promise<ArrayBuffer> {
      return new ArrayBuffer(0);
    },
  } as unknown as D1Database;

  return {
    sqlite,
    db,
    close(): void {
      sqlite.close();
    },
  };
}
