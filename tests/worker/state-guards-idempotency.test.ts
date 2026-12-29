/// <reference types="node" />
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/worker/index.js";
import { sha256Hex } from "../../src/worker/crypto.js";
import type { AppEnv } from "../../src/worker/env.js";

interface InlineSqliteD1 extends D1Database {
  close(): void;
}

function toSqlValue(value: unknown): SQLInputValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") {
    return value;
  }
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Uint8Array) return value;
  return String(value);
}

function createSqliteD1(): InlineSqliteD1 {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  const initSql = readFileSync(resolve(process.cwd(), "migrations/0001_init.sql"), "utf8");
  const seedSql = readFileSync(resolve(process.cwd(), "migrations/0002_seed_config.sql"), "utf8");
  const userOtlpSql = readFileSync(
    resolve(process.cwd(), "migrations/0007_user_otlp_destinations.sql"),
    "utf8",
  );
  const userOtlpPrefsSql = readFileSync(
    resolve(process.cwd(), "migrations/0008_user_otlp_preferences.sql"),
    "utf8",
  );
  sqlite.exec(initSql);
  sqlite.exec(seedSql);
  sqlite.exec(userOtlpSql);
  sqlite.exec(userOtlpPrefsSql);

  const makeStmt = (sql: string, bound: readonly SQLInputValue[] = []): D1PreparedStatement => {
    const stmt: D1PreparedStatement = {
      bind(...values: unknown[]): D1PreparedStatement {
        return makeStmt(sql, values.map(toSqlValue));
      },
      async first<T = unknown>(colName?: string): Promise<T | null> {
        const row = sqlite.prepare(sql).get(...bound) as Record<string, unknown> | undefined;
        if (row === undefined) return null;
        if (colName !== undefined) return (row[colName] ?? null) as T | null;
        return row as unknown as T;
      },
      async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const trimmed = sql.trimStart().toUpperCase();
        const returnsRows =
          trimmed.startsWith("SELECT") ||
          trimmed.startsWith("PRAGMA") ||
          /\bRETURNING\b/i.test(sql);
        if (returnsRows) {
          const rows = sqlite.prepare(sql).all(...bound) as unknown as T[];
          return {
            results: rows,
            success: true,
            meta: {
              duration: 0,
              size_after: 0,
              rows_read: rows.length,
              rows_written: 0,
              last_row_id: 0,
              changed_db: false,
              changes: 0,
            },
          };
        }
        const res = sqlite.prepare(sql).run(...bound);
        return {
          results: [],
          success: true,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: 0,
            rows_written: Number(res.changes),
            last_row_id: Number(res.lastInsertRowid),
            changed_db: Number(res.changes) > 0,
            changes: Number(res.changes),
          },
        };
      },
      async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const rows = sqlite.prepare(sql).all(...bound) as unknown as T[];
        return {
          results: rows,
          success: true,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: rows.length,
            rows_written: 0,
            last_row_id: 0,
            changed_db: false,
            changes: 0,
          },
        };
      },
      raw: (async (options?: { columnNames?: boolean }): Promise<unknown[]> => {
        const rows = sqlite.prepare(sql).all(...bound) as Record<string, unknown>[];
        if (options?.columnNames) {
          const cols = rows.length > 0 ? Object.keys(rows[0] ?? {}) : [];
          return [cols, ...rows.map((r) => Object.values(r))];
        }
        return rows.map((r) => Object.values(r));
      }) as D1PreparedStatement["raw"],
    };
    return stmt;
  };

  return {
    prepare(query: string): D1PreparedStatement {
      return makeStmt(query);
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      sqlite.exec("BEGIN");
      try {
        const results: D1Result<T>[] = [];
        for (const s of statements) {
          results.push(await s.run<T>());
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
      throw new Error("withSession not implemented in inline test harness");
    },
    async dump(): Promise<ArrayBuffer> {
      return new ArrayBuffer(0);
    },
    close(): void {
      sqlite.close();
    },
  };
}

interface SeededSession {
  readonly userId: string;
  readonly token: string;
  readonly csrfToken: string;
}

async function seedSession(
  db: D1Database,
  opts: {
    readonly isAdmin?: boolean;
    readonly previewRole?: "user" | null;
    readonly provider?: string;
    readonly providerUserId?: string;
  } = {},
): Promise<SeededSession> {
  const now = Date.now();
  const userId = `usr_${crypto.randomUUID()}`;
  const provider = opts.provider ?? "github";
  const providerUserId = opts.providerUserId ?? `gh_${crypto.randomUUID()}`;
  const token = `tok_${crypto.randomUUID()}`;
  const csrfToken = `csrf_${crypto.randomUUID()}`;
  const tokenHash = await sha256Hex(token);
  const csrfHash = await sha256Hex(csrfToken);

  await db
    .prepare(
      `INSERT INTO users (id, display_name, avatar_url, created_at, updated_at)
       VALUES (?1, ?2, NULL, ?3, ?3)`,
    )
    .bind(userId, opts.isAdmin ? "Admin User" : "Standard User", now)
    .run();

  await db
    .prepare(
      `INSERT INTO user_identities (provider, provider_user_id, user_id, profile_json, created_at)
       VALUES (?1, ?2, ?3, NULL, ?4)`,
    )
    .bind(provider, providerUserId, userId, now)
    .run();

  if (opts.isAdmin) {
    await db
      .prepare(
        `INSERT INTO admin_allowlist (provider, provider_user_id, note, created_at)
         VALUES (?1, ?2, 'test', ?3)`,
      )
      .bind(provider, providerUserId, now)
      .run();
  }

  await db
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, csrf_hash, preview_role, created_at, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
    )
    .bind(tokenHash, userId, csrfHash, opts.previewRole ?? null, now, now + 86_400_000)
    .run();

  return { userId, token, csrfToken };
}

function authHeaders(
  session: SeededSession,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    Origin: "https://prismoar.test",
    Cookie: `__Host-session=${session.token}; __Host-csrf=${session.csrfToken}`,
    "X-CSRF-Token": session.csrfToken,
    "Content-Type": "application/json",
    ...extra,
  };
}

function makeEnv(db: D1Database, extra: Partial<AppEnv> = {}): AppEnv {
  return {
    ENVIRONMENT: "test",
    APP_ORIGIN: "https://prismoar.test",
    DB: db,
    ...extra,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("net-new Worker state guards, prompt archiving, title stripping, and D1 idempotency", () => {
  it("archives prior published prompt versions atomically when publishing a new version", async () => {
    const db = createSqliteD1();
    try {
      const admin = await seedSession(db, { isAdmin: true });
      const env = makeEnv(db);

      const res = await worker.fetch(
        new Request("https://prismoar.test/api/admin/prompts/chat.system/versions", {
          method: "POST",
          headers: authHeaders(admin),
          body: JSON.stringify({
            contentMd: "<role>Updated system mentor v2</role>",
            changeSummary: "Publish v2",
            publish: true,
          }),
        }),
        env,
      );

      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        readonly success: boolean;
        readonly data: { readonly id: string; readonly versionNumber: number };
      };
      expect(body.success).toBe(true);
      expect(body.data.versionNumber).toBe(2);

      const versions = await db
        .prepare(
          `SELECT id, version_number, status
           FROM prompt_versions
           WHERE prompt_slug = 'chat.system'
           ORDER BY version_number ASC`,
        )
        .all<{ id: string; version_number: number; status: string }>();

      expect(versions.results).toHaveLength(2);
      expect(versions.results[0]?.status).toBe("archived");
      expect(versions.results[1]?.status).toBe("published");
      expect(versions.results[1]?.id).toBe(body.data.id);

      const active = await db
        .prepare(`SELECT active_version_id FROM prompts WHERE slug = 'chat.system'`)
        .first<{ active_version_id: string }>();
      expect(active?.active_version_id).toBe(body.data.id);

      // Unknown prompt slug returns 404 PROMPT_NOT_FOUND without triggering a FK 500 error.
      const missingRes = await worker.fetch(
        new Request("https://prismoar.test/api/admin/prompts/does.not.exist/versions", {
          method: "POST",
          headers: authHeaders(admin),
          body: JSON.stringify({
            contentMd: "<role>Should fail with 404</role>",
            changeSummary: "Unknown slug",
            publish: true,
          }),
        }),
        env,
      );
      expect(missingRes.status).toBe(404);
      const missingBody = (await missingRes.json()) as {
        readonly success: boolean;
        readonly responseCode: string;
      };
      expect(missingBody.success).toBe(false);
      expect(missingBody.responseCode).toBe("PROMPT_NOT_FOUND");
    } finally {
      db.close();
    }
  });

  it("allows retrying POST /api/threads/:id/turn with the same Idempotency-Key after 502 TURN_UPSTREAM_FAILED", async () => {
    const db = createSqliteD1();
    try {
      const user = await seedSession(db);
      const env = makeEnv(db, {
        SARVAM_API_KEY: "test-sarvam-key",
        HOSTED_AI_BASE_URL: "https://api.sarvam.ai/v2",
      });

      const createRes = await worker.fetch(
        new Request("https://prismoar.test/api/threads", {
          method: "POST",
          headers: authHeaders(user),
          body: JSON.stringify({ mode: "guided_chat" }),
        }),
        env,
      );
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { data: { id: string } };
      const threadId = created.data.id;

      const idemKey = "33333333-3333-4333-8333-333333333502";
      const turnBody = JSON.stringify({ message: "Explain idempotent retry recovery" });

      // First attempt: upstream completion fails with 500 -> worker returns 502 TURN_UPSTREAM_FAILED.
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("upstream error", { status: 500 }));
      const firstTurn = await worker.fetch(
        new Request(`https://prismoar.test/api/threads/${threadId}/turn`, {
          method: "POST",
          headers: authHeaders(user, { "Idempotency-Key": idemKey }),
          body: turnBody,
        }),
        env,
      );
      expect(firstTurn.status).toBe(502);
      const firstJson = (await firstTurn.json()) as { responseCode: string };
      expect(firstJson.responseCode).toBe("TURN_UPSTREAM_FAILED");

      // Second attempt with same Idempotency-Key and payload succeeds with 200.
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(
          JSON.stringify({
            model: "sarvam-105b",
            choices: [{ message: { content: "Recovered turn answer." }, finish_reason: "stop" }],
            usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      const retryTurn = await worker.fetch(
        new Request(`https://prismoar.test/api/threads/${threadId}/turn`, {
          method: "POST",
          headers: authHeaders(user, { "Idempotency-Key": idemKey }),
          body: turnBody,
        }),
        env,
      );
      expect(retryTurn.status).toBe(200);
      const retryJson = (await retryTurn.json()) as {
        data: { assistantMessage: { contentText: string } };
      };
      expect(retryJson.data.assistantMessage.contentText).toBe("Recovered turn answer.");
    } finally {
      db.close();
    }
  });

  it("enforces View As User idempotency for admins and 403 for non-admins", async () => {
    const db = createSqliteD1();
    try {
      const admin = await seedSession(db, { isAdmin: true });
      const user = await seedSession(db, { isAdmin: false });
      const env = makeEnv(db);

      const firstEnter = await worker.fetch(
        new Request("https://prismoar.test/api/admin/view-as", {
          method: "POST",
          headers: authHeaders(admin),
        }),
        env,
      );
      expect(firstEnter.status).toBe(200);

      // Repeated call while already in View As User returns 200 idempotently.
      const secondEnter = await worker.fetch(
        new Request("https://prismoar.test/api/admin/view-as", {
          method: "POST",
          headers: authHeaders(admin),
        }),
        env,
      );
      expect(secondEnter.status).toBe(200);

      // Admin route remains blocked (403) while in preview mode.
      const blockedAdminRoute = await worker.fetch(
        new Request("https://prismoar.test/api/admin/prompts", {
          method: "GET",
          headers: authHeaders(admin),
        }),
        env,
      );
      expect(blockedAdminRoute.status).toBe(403);

      // Exit restores admin role.
      const exitRes = await worker.fetch(
        new Request("https://prismoar.test/api/admin/view-as/exit", {
          method: "POST",
          headers: authHeaders(admin),
        }),
        env,
      );
      expect(exitRes.status).toBe(200);

      // Non-admin is always rejected with 403.
      const nonAdminEnter = await worker.fetch(
        new Request("https://prismoar.test/api/admin/view-as", {
          method: "POST",
          headers: authHeaders(user),
        }),
        env,
      );
      expect(nonAdminEnter.status).toBe(403);
    } finally {
      db.close();
    }
  });

  it("enforces D1 idempotency on POST /api/threads and POST /api/threads/import-json", async () => {
    const db = createSqliteD1();
    try {
      const user = await seedSession(db);
      const env = makeEnv(db);
      const createKey = "11111111-1111-4111-8111-111111111111";

      const firstCreate = await worker.fetch(
        new Request("https://prismoar.test/api/threads", {
          method: "POST",
          headers: authHeaders(user, { "Idempotency-Key": createKey }),
          body: JSON.stringify({ mode: "diagnose" }),
        }),
        env,
      );
      expect(firstCreate.status).toBe(201);
      const firstBody = (await firstCreate.json()) as { data: { id: string } };

      const replayCreate = await worker.fetch(
        new Request("https://prismoar.test/api/threads", {
          method: "POST",
          headers: authHeaders(user, { "Idempotency-Key": createKey }),
          body: JSON.stringify({ mode: "diagnose" }),
        }),
        env,
      );
      expect(replayCreate.status).toBe(201);
      const replayBody = (await replayCreate.json()) as { data: { id: string } };
      expect(replayBody.data.id).toBe(firstBody.data.id);

      const mismatchCreate = await worker.fetch(
        new Request("https://prismoar.test/api/threads", {
          method: "POST",
          headers: authHeaders(user, { "Idempotency-Key": createKey }),
          body: JSON.stringify({ mode: "quest" }),
        }),
        env,
      );
      expect(mismatchCreate.status).toBe(422);

      const importKey = "22222222-2222-4222-8222-222222222222";
      const importPayload = JSON.stringify({
        title: "Deploy \u{1F1FA}\u{1F1F8} edge 1\u{FE0F}\u{20E3} lab",
        mode: "guided_chat",
        messages: [{ role: "user", contentText: "Explain D1 batching." }],
      });

      const firstImport = await worker.fetch(
        new Request("https://prismoar.test/api/threads/import-json", {
          method: "POST",
          headers: authHeaders(user, { "Idempotency-Key": importKey }),
          body: importPayload,
        }),
        env,
      );
      expect(firstImport.status).toBe(201);
      const importBody = (await firstImport.json()) as { data: { id: string } };
      const importedRow = await db
        .prepare(`SELECT title FROM threads WHERE id = ?1`)
        .bind(importBody.data.id)
        .first<{ title: string }>();
      expect(importedRow?.title).toBe("Deploy edge lab");

      const replayImport = await worker.fetch(
        new Request("https://prismoar.test/api/threads/import-json", {
          method: "POST",
          headers: authHeaders(user, { "Idempotency-Key": importKey }),
          body: importPayload,
        }),
        env,
      );
      expect(replayImport.status).toBe(201);
      const replayImportBody = (await replayImport.json()) as { data: { id: string } };
      expect(replayImportBody.data.id).toBe(importBody.data.id);
    } finally {
      db.close();
    }
  });

  it("strips emojis on PATCH /api/threads/:id and preserves manual titles during auto-title turn completion", async () => {
    const db = createSqliteD1();
    try {
      const user = await seedSession(db);
      const env = makeEnv(db, {
        SARVAM_API_KEY: "test-sarvam-key",
        HOSTED_AI_BASE_URL: "https://api.sarvam.ai/v2",
      });

      const createRes = await worker.fetch(
        new Request("https://prismoar.test/api/threads", {
          method: "POST",
          headers: authHeaders(user),
          body: JSON.stringify({ mode: "guided_chat" }),
        }),
        env,
      );
      const created = (await createRes.json()) as { data: { id: string } };
      const threadId = created.data.id;

      // Rename strips emojis and flags; emoji-only rename keeps previous title.
      const patchRes = await worker.fetch(
        new Request(`https://prismoar.test/api/threads/${threadId}`, {
          method: "PATCH",
          headers: authHeaders(user),
          body: JSON.stringify({ title: "SQLite \u{1F680} WAL \u{1F1FA}\u{1F1F8} tuning" }),
        }),
        env,
      );
      expect(patchRes.status).toBe(200);
      const patchedRow = await db
        .prepare(`SELECT title, title_source FROM threads WHERE id = ?1`)
        .bind(threadId)
        .first<{ title: string; title_source: string }>();
      expect(patchedRow?.title).toBe("SQLite WAL tuning");
      expect(patchedRow?.title_source).toBe("manual");

      // Create a second pending thread to verify concurrent manual rename wins over auto-title.
      const pendingRes = await worker.fetch(
        new Request("https://prismoar.test/api/threads", {
          method: "POST",
          headers: authHeaders(user),
          body: JSON.stringify({ mode: "guided_chat" }),
        }),
        env,
      );
      const pendingThreadId = ((await pendingRes.json()) as { data: { id: string } }).data.id;

      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/chat/completions")) {
          // Simulate concurrent manual rename before auto-title write commits.
          await db
            .prepare(`UPDATE threads SET title = 'User Manual Title', title_source = 'manual' WHERE id = ?1`)
            .bind(pendingThreadId)
            .run();
          return new Response(
            JSON.stringify({
              id: "cmpl_1",
              model: "sarvam-105b",
              choices: [{ message: { role: "assistant", content: "Auto-title test reply" } }],
              usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      });

      const turnRes = await worker.fetch(
        new Request(`https://prismoar.test/api/threads/${pendingThreadId}/turn`, {
          method: "POST",
          headers: authHeaders(user, {
            "Idempotency-Key": "33333333-3333-4333-8333-333333333333",
          }),
          body: JSON.stringify({
            message: "How does D1 batching work?",
            model: "sarvam-105b",
          }),
        }),
        env,
      );
      expect(turnRes.status).toBe(200);
      const turnBody = (await turnRes.json()) as {
        data: { title: string; titleSource: string };
      };
      expect(turnBody.data.title).toBe("User Manual Title");
      expect(turnBody.data.titleSource).toBe("manual");

      // Replaying the same Idempotency-Key returns the cached response without calling upstream again.
      const callsAfterFirst = fetchSpy.mock.calls.length;
      const replayTurn = await worker.fetch(
        new Request(`https://prismoar.test/api/threads/${pendingThreadId}/turn`, {
          method: "POST",
          headers: authHeaders(user, {
            "Idempotency-Key": "33333333-3333-4333-8333-333333333333",
          }),
          body: JSON.stringify({
            message: "How does D1 batching work?",
            model: "sarvam-105b",
          }),
        }),
        env,
      );
      expect(replayTurn.status).toBe(200);
      expect(fetchSpy.mock.calls.length).toBe(callsAfterFirst);
    } finally {
      db.close();
    }
  });

  it("allocates prompt versions atomically under concurrent publishes and retries transient UNIQUE conflicts up to 3 attempts", async () => {
    const db = createSqliteD1();
    try {
      const admin = await seedSession(db, { isAdmin: true });

      // 1. Wrap db.batch to fail once with a SQLite UNIQUE constraint error, then succeed on retry.
      let transientAttempts = 0;
      const retryDb: D1Database = {
        prepare: (query: string) => db.prepare(query),
        exec: (query: string) => db.exec(query),
        withSession: (constraintOrBookmark?: string) => db.withSession(constraintOrBookmark),
        dump: () => db.dump(),
        async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
          transientAttempts += 1;
          if (transientAttempts === 1) {
            throw new Error(
              "D1_ERROR: UNIQUE constraint failed: prompt_versions.prompt_slug, prompt_versions.version_number: SQLITE_CONSTRAINT",
            );
          }
          return db.batch<T>(statements);
        },
      };

      const retryRes = await worker.fetch(
        new Request("https://prismoar.test/api/admin/prompts/chat.system/versions", {
          method: "POST",
          headers: authHeaders(admin),
          body: JSON.stringify({
            contentMd: "<role>Retried system mentor v2</role>",
            changeSummary: "Publish v2 after transient conflict",
            publish: true,
          }),
        }),
        makeEnv(retryDb),
      );
      expect(retryRes.status).toBe(201);
      expect(transientAttempts).toBe(2);
      const retryBody = (await retryRes.json()) as {
        readonly success: boolean;
        readonly data: { readonly id: string; readonly versionNumber: number; readonly published: boolean };
      };
      expect(retryBody.success).toBe(true);
      expect(retryBody.data.versionNumber).toBe(2);
      expect(retryBody.data.published).toBe(true);

      const activeAfterRetry = await db
        .prepare(`SELECT active_version_id FROM prompts WHERE slug = 'chat.system'`)
        .first<{ active_version_id: string }>();
      expect(activeAfterRetry?.active_version_id).toBe(retryBody.data.id);

      const auditsAfterRetry = await db
        .prepare(`SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'prompt.publish'`)
        .first<{ cnt: number }>();
      expect(auditsAfterRetry?.cnt).toBe(1);

      // 2. Concurrent publishes with delayed first() reads both succeed with distinct version numbers.
      const delayedDb: D1Database = {
        prepare(query: string): D1PreparedStatement {
          const inner = db.prepare(query);
          const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => ({
            bind: (...values: unknown[]) => wrap(stmt.bind(...values)),
            first: async <T = unknown>(colName?: string): Promise<T | null> => {
              await new Promise((r) => setTimeout(r, 15));
              return colName !== undefined ? stmt.first<T>(colName) : stmt.first<T>();
            },
            run: <T = Record<string, unknown>>() => stmt.run<T>(),
            all: <T = Record<string, unknown>>() => stmt.all<T>(),
            raw: stmt.raw.bind(stmt),
          });
          return wrap(inner);
        },
        batch: <T = unknown>(statements: D1PreparedStatement[]) => db.batch<T>(statements),
        exec: (query: string) => db.exec(query),
        withSession: (constraintOrBookmark?: string) => db.withSession(constraintOrBookmark),
        dump: () => db.dump(),
      };

      const [conc1, conc2] = await Promise.all([
        worker.fetch(
          new Request("https://prismoar.test/api/admin/prompts/chat.system/versions", {
            method: "POST",
            headers: authHeaders(admin),
            body: JSON.stringify({
              contentMd: "<role>Concurrent publish A</role>",
              changeSummary: "Concurrent A",
              publish: true,
            }),
          }),
          makeEnv(delayedDb),
        ),
        worker.fetch(
          new Request("https://prismoar.test/api/admin/prompts/chat.system/versions", {
            method: "POST",
            headers: authHeaders(admin),
            body: JSON.stringify({
              contentMd: "<role>Concurrent publish B</role>",
              changeSummary: "Concurrent B",
              publish: true,
            }),
          }),
          makeEnv(delayedDb),
        ),
      ]);
      expect(conc1.status).toBe(201);
      expect(conc2.status).toBe(201);
      const conc1Body = (await conc1.json()) as { data: { id: string; versionNumber: number } };
      const conc2Body = (await conc2.json()) as { data: { id: string; versionNumber: number } };
      expect([conc1Body.data.versionNumber, conc2Body.data.versionNumber].sort((a, b) => a - b)).toEqual([3, 4]);

      const publishedRows = await db
        .prepare(`SELECT id FROM prompt_versions WHERE prompt_slug = 'chat.system' AND status = 'published'`)
        .all<{ id: string }>();
      expect(publishedRows.results).toHaveLength(1);
      const activeAfterConc = await db
        .prepare(`SELECT active_version_id FROM prompts WHERE slug = 'chat.system'`)
        .first<{ active_version_id: string }>();
      expect(activeAfterConc?.active_version_id).toBe(publishedRows.results[0]?.id);

      // 3. Persistent UNIQUE constraint errors exhaust 3 retries and return HTTP 409 retryable: true without audit logs or stale active_version_id.
      let conflictAttempts = 0;
      const alwaysConflictDb: D1Database = {
        prepare: (query: string) => db.prepare(query),
        exec: (query: string) => db.exec(query),
        withSession: (constraintOrBookmark?: string) => db.withSession(constraintOrBookmark),
        dump: () => db.dump(),
        async batch<T = unknown>(_statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
          conflictAttempts += 1;
          throw new Error(
            "UNIQUE constraint failed: prompt_versions.prompt_slug, prompt_versions.version_number",
          );
        },
      };

      const conflictRes = await worker.fetch(
        new Request("https://prismoar.test/api/admin/prompts/chat.system/versions", {
          method: "POST",
          headers: authHeaders(admin),
          body: JSON.stringify({
            contentMd: "<role>Conflicting publish</role>",
            changeSummary: "Always conflicts",
            publish: true,
          }),
        }),
        makeEnv(alwaysConflictDb),
      );
      expect(conflictRes.status).toBe(409);
      expect(conflictAttempts).toBe(3);
      const conflictBody = (await conflictRes.json()) as {
        readonly success: boolean;
        readonly responseCode: string;
        readonly error: { readonly retryable: boolean } | null;
      };
      expect(conflictBody.success).toBe(false);
      expect(conflictBody.responseCode).toBe("PROMPT_VERSION_CONFLICT");
      expect(conflictBody.error?.retryable).toBe(true);

      const activeAfterConflict = await db
        .prepare(`SELECT active_version_id FROM prompts WHERE slug = 'chat.system'`)
        .first<{ active_version_id: string }>();
      expect(activeAfterConflict?.active_version_id).toBe(activeAfterConc?.active_version_id);

      const auditsAfterConflict = await db
        .prepare(`SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'prompt.publish'`)
        .first<{ cnt: number }>();
      expect(auditsAfterConflict?.cnt).toBe(3);
    } finally {
      db.close();
    }
  });
});
