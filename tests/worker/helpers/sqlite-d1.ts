/// <reference types="node" />
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { sha256Hex } from "../../../src/worker/crypto.js";

const REPO_ROOT = resolve(process.cwd());
const INIT_SQL = readFileSync(resolve(REPO_ROOT, "migrations/0001_init.sql"), "utf8");
const SEED_SQL = readFileSync(resolve(REPO_ROOT, "migrations/0002_seed_config.sql"), "utf8");

function toSqlInput(value: unknown): SQLInputValue {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") {
    return value;
  }
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return JSON.stringify(value);
}

function normalizeRow<T>(row: unknown): T {
  if (typeof row === "object" && row !== null) {
    return { ...(row as Record<string, unknown>) } as T;
  }
  return row as T;
}

function makeMeta(changes: number, lastRowId: number, rowsRead: number): D1Meta & Record<string, unknown> {
  return {
    duration: 0,
    size_after: 0,
    rows_read: rowsRead,
    rows_written: changes,
    last_row_id: lastRowId,
    changed_db: changes > 0,
    changes,
  };
}

class SqliteD1PreparedStatement implements D1PreparedStatement {
  private readonly db: DatabaseSync;
  private readonly query: string;
  private readonly boundValues: SQLInputValue[];

  constructor(db: DatabaseSync, query: string, boundValues: SQLInputValue[] = []) {
    this.db = db;
    this.query = query;
    this.boundValues = boundValues;
  }

  bind(...values: unknown[]): D1PreparedStatement {
    return new SqliteD1PreparedStatement(
      this.db,
      this.query,
      values.map((value) => toSqlInput(value)),
    );
  }

  async first<T = unknown>(colName: string): Promise<T | null>;
  async first<T = Record<string, unknown>>(): Promise<T | null>;
  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const stmt = this.db.prepare(this.query);
    const row = stmt.get(...this.boundValues);
    if (row === undefined) {
      return null;
    }
    const normalized = normalizeRow<Record<string, unknown>>(row);
    if (colName !== undefined) {
      return (normalized[colName] as T | undefined) ?? null;
    }
    return normalized as T;
  }

  executeSync<T = Record<string, unknown>>(): D1Result<T> {
    const trimmed = this.query.trimStart().toUpperCase();
    const isSelect =
      trimmed.startsWith("SELECT") ||
      trimmed.startsWith("WITH") ||
      trimmed.startsWith("PRAGMA") ||
      trimmed.includes(" RETURNING ");
    const stmt = this.db.prepare(this.query);
    if (isSelect) {
      const rows = stmt.all(...this.boundValues).map((row) => normalizeRow<T>(row));
      return {
        success: true,
        results: rows,
        meta: makeMeta(0, 0, rows.length),
      };
    }
    const info = stmt.run(...this.boundValues);
    const changes = Number(info.changes);
    const lastRowId = Number(info.lastInsertRowid);
    return {
      success: true,
      results: [],
      meta: makeMeta(changes, lastRowId, 0),
    };
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.executeSync<T>();
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const stmt = this.db.prepare(this.query);
    const rows = stmt.all(...this.boundValues).map((row) => normalizeRow<T>(row));
    return {
      success: true,
      results: rows,
      meta: makeMeta(0, 0, rows.length),
    };
  }

  async raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  async raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<[string[], ...T[]] | T[]> {
    const stmt = this.db.prepare(this.query);
    const rows = stmt.all(...this.boundValues).map((row) => normalizeRow<Record<string, unknown>>(row));
    const keys = rows.length > 0 && rows[0] !== undefined ? Object.keys(rows[0]) : [];
    const values = rows.map((row) => keys.map((key) => row[key]) as T);
    if (options?.columnNames === true) {
      return [keys, ...values];
    }
    return values;
  }
}

class SqliteD1Session implements D1DatabaseSession {
  private readonly parent: SqliteD1Database;

  constructor(parent: SqliteD1Database) {
    this.parent = parent;
  }

  prepare(query: string): D1PreparedStatement {
    return this.parent.prepare(query);
  }

  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    return this.parent.batch<T>(statements);
  }

  getBookmark(): D1SessionBookmark | null {
    return "sqlite-test-bookmark";
  }
}

/**
 * In-memory Node 22 SQLite adapter implementing Cloudflare D1Database
 * with real schema constraints, FTS5 triggers, and transactional batch().
 */
export class SqliteD1Database implements D1Database {
  readonly rawDb: DatabaseSync;

  constructor(options?: { readonly seedConfig?: boolean }) {
    this.rawDb = new DatabaseSync(":memory:");
    this.rawDb.exec("PRAGMA foreign_keys = ON;");
    this.rawDb.exec(INIT_SQL);
    if (options?.seedConfig !== false) {
      this.rawDb.exec(SEED_SQL);
    }
  }

  prepare(query: string): D1PreparedStatement {
    return new SqliteD1PreparedStatement(this.rawDb, query);
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    if (statements.length === 0) {
      return [];
    }
    this.rawDb.exec("BEGIN");
    try {
      const results: D1Result<T>[] = [];
      for (const stmt of statements) {
        if (stmt instanceof SqliteD1PreparedStatement) {
          results.push(stmt.executeSync<T>());
        } else {
          results.push(await stmt.run<T>());
        }
      }
      this.rawDb.exec("COMMIT");
      return results;
    } catch (err) {
      this.rawDb.exec("ROLLBACK");
      throw err;
    }
  }

  async exec(query: string): Promise<D1ExecResult> {
    this.rawDb.exec(query);
    return { count: 1, duration: 0 };
  }

  withSession(_constraintOrBookmark?: D1SessionBookmark | D1SessionConstraint): D1DatabaseSession {
    return new SqliteD1Session(this);
  }

  async dump(): Promise<ArrayBuffer> {
    return new ArrayBuffer(0);
  }

  close(): void {
    this.rawDb.close();
  }
}

export function createSqliteD1(options?: { readonly seedConfig?: boolean }): SqliteD1Database {
  return new SqliteD1Database(options);
}

export interface SeededSession {
  readonly userId: string;
  readonly sessionToken: string;
  readonly csrfToken: string;
  readonly cookieHeader: string;
  readonly origin: string;
}

export interface SeedSessionOptions {
  readonly userId?: string;
  readonly displayName?: string;
  readonly provider?: string;
  readonly providerUserId?: string;
  readonly isAdmin?: boolean;
  readonly previewRole?: "user" | null;
  readonly origin?: string;
  readonly nowMs?: number;
}

/**
 * Seeds a user, linked identity, optional admin allowlist entry, and active session
 * returning ready-to-use Cookie and CSRF tokens for authenticated route tests.
 */
export async function seedUserSession(
  db: D1Database,
  options: SeedSessionOptions = {},
): Promise<SeededSession> {
  const now = options.nowMs ?? Date.now();
  const userId = options.userId ?? `usr_${crypto.randomUUID()}`;
  const displayName = options.displayName ?? "Test Learner";
  const provider = options.provider ?? "github";
  const providerUserId = options.providerUserId ?? `gh_${crypto.randomUUID().slice(0, 8)}`;
  const sessionToken = `sess_${crypto.randomUUID().replace(/-/g, "")}`;
  const csrfToken = `csrf_${crypto.randomUUID().replace(/-/g, "")}`;
  const tokenHash = await sha256Hex(sessionToken);
  const csrfHash = await sha256Hex(csrfToken);
  const expiresAt = now + 7 * 86_400_000;
  const origin = options.origin ?? "https://prismoar.example.com";

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT OR IGNORE INTO users (id, display_name, avatar_url, created_at, updated_at)
         VALUES (?1, ?2, NULL, ?3, ?3)`,
      )
      .bind(userId, displayName, now),
    db
      .prepare(
        `INSERT OR IGNORE INTO user_identities (provider, provider_user_id, user_id, profile_json, created_at)
         VALUES (?1, ?2, ?3, '{}', ?4)`,
      )
      .bind(provider, providerUserId, userId, now),
    db
      .prepare(
        `INSERT INTO sessions (token_hash, user_id, csrf_hash, preview_role, expires_at, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
      )
      .bind(tokenHash, userId, csrfHash, options.previewRole ?? null, expiresAt, now),
  ];

  if (options.isAdmin === true) {
    stmts.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO admin_allowlist (provider, provider_user_id, note, added_by, created_at)
           VALUES (?1, ?2, 'test-admin', 'test', ?3)`,
        )
        .bind(provider, providerUserId, now),
    );
  }

  await db.batch(stmts);

  return {
    userId,
    sessionToken,
    csrfToken,
    cookieHeader: `__Host-session=${sessionToken}; __Host-csrf=${csrfToken}`,
    origin,
  };
}

/**
 * Builds authenticated headers including CSRF and Origin for mutating requests.
 */
export function buildAuthHeaders(
  session: SeededSession,
  extra?: Readonly<Record<string, string>>,
): Headers {
  const headers = new Headers({
    Cookie: session.cookieHeader,
    "X-CSRF-Token": session.csrfToken,
    Origin: session.origin,
    "Content-Type": "application/json",
  });
  if (extra !== undefined) {
    for (const [key, value] of Object.entries(extra)) {
      headers.set(key, value);
    }
  }
  return headers;
}
