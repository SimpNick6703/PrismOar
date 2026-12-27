import { describe, expect, it } from "vitest";
import { CSRF_COOKIE, SESSION_COOKIE } from "../../src/worker/auth.js";
import { sha256Hex } from "../../src/worker/crypto.js";
import type { AppEnv } from "../../src/worker/env.js";
import worker from "../../src/worker/index.js";
import { createSqliteD1Harness, type SqliteD1Harness } from "./helpers/sqlite-d1.js";

const ORIGIN = "https://prismoar.example.com";

interface AuthContext {
  readonly userId: string;
  readonly cookieHeader: string;
  readonly csrfToken: string;
  readonly env: AppEnv;
}

async function seedAuthenticatedUser(testDb: SqliteD1Harness, userId = "usr_test_1"): Promise<AuthContext> {
  const now = Date.now();
  const sessionToken = `sess_${userId}_token`;
  const csrfToken = `csrf_${userId}_token`;
  const sessionHash = await sha256Hex(sessionToken);
  const csrfHash = await sha256Hex(csrfToken);

  testDb.sqlite
    .prepare(
      `INSERT INTO users (id, display_name, created_at, updated_at)
       VALUES (?, 'Security Tester', ?, ?)`,
    )
    .run(userId, now, now);

  testDb.sqlite
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, csrf_hash, preview_role, expires_at, created_at)
       VALUES (?, ?, ?, NULL, ?, ?)`,
    )
    .run(sessionHash, userId, csrfHash, now + 86_400_000, now);

  return {
    userId,
    cookieHeader: `${SESSION_COOKIE}=${sessionToken}; ${CSRF_COOKIE}=${csrfToken}`,
    csrfToken,
    env: {
      DB: testDb.db,
      APP_ORIGIN: ORIGIN,
      ENVIRONMENT: "production",
    },
  };
}

function authedRequest(
  auth: AuthContext,
  method: string,
  path: string,
  body?: unknown,
): Request {
  const headers: Record<string, string> = {
    Cookie: auth.cookieHeader,
  };
  if (method !== "GET" && method !== "HEAD") {
    headers["Origin"] = ORIGIN;
    headers["X-CSRF-Token"] = auth.csrfToken;
  }
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : null,
  });
}

describe("workspace Git export hardening", () => {
  it("rejects unsafe paths and binary null bytes with 400 and inserts 0 exported_repos rows", async () => {
    const testDb = createSqliteD1Harness();
    try {
      const auth = await seedAuthenticatedUser(testDb);
      const now = Date.now();
      testDb.sqlite
        .prepare(
          `INSERT INTO threads (id, user_id, title, title_source, mode, last_activity_at, expires_at, created_at)
           VALUES ('thr_1', ?, 'Export Thread', 'manual', 'guided_chat', ?, ?, ?)`,
        )
        .run(auth.userId, now, now + 86_400_000, now);

      const unsafePayloads: ReadonlyArray<ReadonlyArray<{ path: string; content: string }>> = [
        [{ path: ".git/info/exclude.txt", content: "hello\u0000world" }],
        [{ path: ".git/hooks/marker\u0000.md", content: "inert-marker-1" }],
        [{ path: ".GIT/config.txt", content: "ok" }],
        [{ path: "notes/a\u0000.md", content: "ok" }],
        [{ path: "notes/a.md", content: "hello\u0000world" }],
        [{ path: "./notes/a.md", content: "ok" }],
        [{ path: "docs/./marker.md", content: "inert-marker-2" }],
        [{ path: "C:/notes/a.md", content: "ok" }],
        [{ path: " notes/valid.md ", content: "# Valid\n" }],
        [{ path: "docs/note.md ", content: "inert-marker-3" }],
        [{ path: ".md", content: "dotfile" }],
      ];

      for (const files of unsafePayloads) {
        const res = await worker.fetch(
          authedRequest(auth, "POST", "/api/threads/thr_1/export-git/prepare", { files }),
          auth.env,
        );
        expect(res.status, `expected 400 for ${JSON.stringify(files)}`).toBe(400);
        const json = (await res.json()) as { success: boolean; responseCode: string };
        expect(json.success).toBe(false);
        expect(["INVALID_EXPORT_PATH", "DISALLOWED_FILE_TYPE"]).toContain(json.responseCode);
      }

      const countRow = testDb.sqlite
        .prepare(`SELECT COUNT(*) AS cnt FROM exported_repos`)
        .get() as { cnt: number };
      expect(countRow.cnt).toBe(0);

      // Valid payload succeeds.
      const okRes = await worker.fetch(
        authedRequest(auth, "POST", "/api/threads/thr_1/export-git/prepare", {
          files: [{ path: "notes/valid.md", content: "# Valid\n" }],
        }),
        auth.env,
      );
      expect(okRes.status).toBe(200);
    } finally {
      testDb.close();
    }
  });

  it("atomically enforces the 5-per-24h export quota under concurrent requests and keeps no-op free", async () => {
    const testDb = createSqliteD1Harness({ statementDelayMs: 15 });
    try {
      const auth = await seedAuthenticatedUser(testDb);
      const now = Date.now();
      testDb.sqlite
        .prepare(
          `INSERT INTO threads (id, user_id, title, title_source, mode, last_activity_at, expires_at, created_at)
           VALUES ('thr_race', ?, 'Race Thread', 'manual', 'guided_chat', ?, ?, ?)`,
        )
        .run(auth.userId, now, now + 86_400_000, now);

      const responses = await Promise.all(
        Array.from({ length: 6 }, (_, idx) =>
          worker.fetch(
            authedRequest(auth, "POST", "/api/threads/thr_race/export-git/prepare", {
              files: [{ path: `notes/export-${idx}.md`, content: `# Export ${idx}\n` }],
            }),
            auth.env,
          ),
        ),
      );

      const statuses = responses.map((r) => r.status);
      const okCount = statuses.filter((s) => s === 200).length;
      const limitedCount = statuses.filter((s) => s === 429).length;
      expect(okCount).toBe(5);
      expect(limitedCount).toBe(1);

      const dbCount = testDb.sqlite
        .prepare(`SELECT COUNT(*) AS cnt FROM exported_repos WHERE user_id = ?`)
        .get(auth.userId) as { cnt: number };
      expect(dbCount.cnt).toBe(5);

      // Verify a no-op export matching last_export_hash still returns 200 NO_CHANGES_TO_EXPORT.
      const okIndex = responses.findIndex((r) => r.status === 200);
      expect(okIndex).toBeGreaterThanOrEqual(0);
      const firstBody = (await responses[okIndex]?.json()) as {
        data?: { contentSha256?: string; repoName?: string };
      };
      expect(firstBody.data?.repoName).toBeDefined();
      expect(firstBody.data?.contentSha256).toBeDefined();

      const finalizeRes = await worker.fetch(
        authedRequest(auth, "PATCH", "/api/threads/thr_race/export-git/head", {
          repoName: firstBody.data?.repoName,
          headSha: "0123456789abcdef0123456789abcdef01234567",
          contentSha256: firstBody.data?.contentSha256,
        }),
        auth.env,
      );
      expect(finalizeRes.status).toBe(200);

      const noOpRes = await worker.fetch(
        authedRequest(auth, "POST", "/api/threads/thr_race/export-git/prepare", {
          files: [{ path: `notes/export-${okIndex}.md`, content: `# Export ${okIndex}\n` }],
        }),
        auth.env,
      );
      expect(noOpRes.status).toBe(200);
      const noOpJson = (await noOpRes.json()) as { responseCode: string; data: { changed: boolean } };
      expect(noOpJson.responseCode).toBe("NO_CHANGES_TO_EXPORT");
      expect(noOpJson.data.changed).toBe(false);
    } finally {
      testDb.close();
    }
  });

  it("verifies pending export ownership, content hash, and hex headSha before updating last_export_hash", async () => {
    const testDb = createSqliteD1Harness();
    try {
      const auth = await seedAuthenticatedUser(testDb);
      const now = Date.now();
      testDb.sqlite
        .prepare(
          `INSERT INTO threads (id, user_id, title, title_source, mode, last_export_hash, last_activity_at, expires_at, created_at)
           VALUES ('thr_head', ?, 'Head Thread', 'manual', 'guided_chat', 'original_hash', ?, ?, ?)`,
        )
        .run(auth.userId, now, now + 86_400_000, now);

      // 1. Nonexistent repoName -> 404 EXPORT_NOT_FOUND, last_export_hash unchanged.
      const missingRes = await worker.fetch(
        authedRequest(auth, "PATCH", "/api/threads/thr_head/export-git/head", {
          repoName: "nonexistent-repo-marker",
          headSha: "0000000000000000000000000000000000000000",
          contentSha256: "forged-content-sha256-marker",
        }),
        auth.env,
      );
      expect(missingRes.status).toBe(404);
      const missingJson = (await missingRes.json()) as { responseCode: string };
      expect(missingJson.responseCode).toBe("EXPORT_NOT_FOUND");

      // 2. Invalid headSha -> 400 INVALID_PAYLOAD.
      const badShaRes = await worker.fetch(
        authedRequest(auth, "PATCH", "/api/threads/thr_head/export-git/head", {
          repoName: "nonexistent-repo-marker",
          headSha: "not-a-hex-sha!!",
          contentSha256: "forged-content-sha256-marker",
        }),
        auth.env,
      );
      expect(badShaRes.status).toBe(400);

      // 3. Prepare a real export, then try with mismatched contentSha256 -> 404 EXPORT_NOT_FOUND.
      const prepRes = await worker.fetch(
        authedRequest(auth, "POST", "/api/threads/thr_head/export-git/prepare", {
          files: [{ path: "notes/plan.md", content: "# Plan\n" }],
        }),
        auth.env,
      );
      expect(prepRes.status).toBe(200);
      const prepJson = (await prepRes.json()) as {
        data: { repoName: string; contentSha256: string };
      };

      const wrongHashRes = await worker.fetch(
        authedRequest(auth, "PATCH", "/api/threads/thr_head/export-git/head", {
          repoName: prepJson.data.repoName,
          headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          contentSha256: "wrong_hash",
        }),
        auth.env,
      );
      expect(wrongHashRes.status).toBe(404);

      const threadBefore = testDb.sqlite
        .prepare(`SELECT last_export_hash FROM threads WHERE id = 'thr_head'`)
        .get() as { last_export_hash: string };
      expect(threadBefore.last_export_hash).toBe("original_hash");

      // 4. Matching pending_push export succeeds and updates last_export_hash.
      const validRes = await worker.fetch(
        authedRequest(auth, "PATCH", "/api/threads/thr_head/export-git/head", {
          repoName: prepJson.data.repoName,
          headSha: "abcdef1234567890abcdef1234567890abcdef12",
          contentSha256: prepJson.data.contentSha256,
        }),
        auth.env,
      );
      expect(validRes.status).toBe(200);

      const threadAfter = testDb.sqlite
        .prepare(`SELECT last_export_hash FROM threads WHERE id = 'thr_head'`)
        .get() as { last_export_hash: string };
      expect(threadAfter.last_export_hash).toBe(prepJson.data.contentSha256);

      // 5. Re-finalizing an already-active export returns 404 EXPORT_NOT_FOUND.
      const replayRes = await worker.fetch(
        authedRequest(auth, "PATCH", "/api/threads/thr_head/export-git/head", {
          repoName: prepJson.data.repoName,
          headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          contentSha256: prepJson.data.contentSha256,
        }),
        auth.env,
      );
      expect(replayRes.status).toBe(404);
    } finally {
      testDb.close();
    }
  });

  it("rejects non-array or mixed malformed body.files with 400 INVALID_PAYLOAD and inserts 0 rows", async () => {
    const testDb = createSqliteD1Harness();
    try {
      const auth = await seedAuthenticatedUser(testDb);
      const now = Date.now();
      testDb.sqlite
        .prepare(
          `INSERT INTO threads (id, user_id, title, title_source, mode, last_activity_at, expires_at, created_at)
           VALUES ('thr_malformed', ?, 'Malformed Files Thread', 'manual', 'guided_chat', ?, ?, ?)`,
        )
        .run(auth.userId, now, now + 86_400_000, now);

      const malformedPayloads: readonly unknown[] = [
        { files: "not-an-array" },
        {},
        {
          files: [
            { path: "notes/valid.md", content: "# Valid\n" },
            { path: "notes/missing-content.md" },
          ],
        },
        {
          files: [
            { path: "notes/valid.md", content: "# Valid\n" },
            { path: 123, content: "numeric path" },
          ],
        },
        {
          files: [
            { path: "notes/valid.md", content: "# Valid\n" },
            null,
          ],
        },
      ];

      for (const payload of malformedPayloads) {
        const res = await worker.fetch(
          authedRequest(auth, "POST", "/api/threads/thr_malformed/export-git/prepare", payload),
          auth.env,
        );
        expect(res.status, `expected 400 for ${JSON.stringify(payload)}`).toBe(400);
        const json = (await res.json()) as { success: boolean; responseCode: string };
        expect(json.success).toBe(false);
        expect(json.responseCode).toBe("INVALID_PAYLOAD");
      }

      const countRow = testDb.sqlite
        .prepare(`SELECT COUNT(*) AS cnt FROM exported_repos`)
        .get() as { cnt: number };
      expect(countRow.cnt).toBe(0);
    } finally {
      testDb.close();
    }
  });

  it("rejects expired exported_repos rows and rolls back atomically when PATCH /export-git/head fails mid-batch", async () => {
    const testDb = createSqliteD1Harness();
    try {
      const auth = await seedAuthenticatedUser(testDb);
      const now = Date.now();
      testDb.sqlite
        .prepare(
          `INSERT INTO threads (id, user_id, title, title_source, mode, last_export_hash, last_activity_at, expires_at, created_at)
           VALUES ('thr_atomic', ?, 'Atomic Thread', 'manual', 'guided_chat', 'original_hash', ?, ?, ?)`,
        )
        .run(auth.userId, now, now + 86_400_000, now);

      // 1. Expired pending_push row must return 404 EXPORT_NOT_FOUND without mutating state.
      testDb.sqlite
        .prepare(
          `INSERT INTO exported_repos (repo_name, user_id, thread_id, branch, content_sha256, status, created_at, expires_at)
           VALUES ('expired-repo', ?, 'thr_atomic', 'main', 'expired_content_hash', 'pending_push', ?, ?)`,
        )
        .run(auth.userId, now - 120_000, now - 60_000);

      const expiredRes = await worker.fetch(
        authedRequest(auth, "PATCH", "/api/threads/thr_atomic/export-git/head", {
          repoName: "expired-repo",
          headSha: "1111111111111111111111111111111111111111",
          contentSha256: "expired_content_hash",
        }),
        auth.env,
      );
      expect(expiredRes.status).toBe(404);
      const expiredJson = (await expiredRes.json()) as { responseCode: string };
      expect(expiredJson.responseCode).toBe("EXPORT_NOT_FOUND");

      const expiredRow = testDb.sqlite
        .prepare(`SELECT status, head_sha FROM exported_repos WHERE repo_name = 'expired-repo'`)
        .get() as { status: string; head_sha: string | null };
      expect(expiredRow.status).toBe("pending_push");
      expect(expiredRow.head_sha).toBeNull();

      const threadAfterExpired = testDb.sqlite
        .prepare(`SELECT last_export_hash FROM threads WHERE id = 'thr_atomic'`)
        .get() as { last_export_hash: string };
      expect(threadAfterExpired.last_export_hash).toBe("original_hash");

      // 2. Unexpired pending_push row rolls back atomically if threads update fails mid-batch.
      testDb.sqlite
        .prepare(
          `INSERT INTO exported_repos (repo_name, user_id, thread_id, branch, content_sha256, status, created_at, expires_at)
           VALUES ('atomic-repo', ?, 'thr_atomic', 'main', 'atomic_content_hash', 'pending_push', ?, ?)`,
        )
        .run(auth.userId, now, now + 86_400_000);

      testDb.sqlite.exec(`
        CREATE TRIGGER fail_threads_update_once
        BEFORE UPDATE ON threads
        BEGIN
          SELECT RAISE(ABORT, 'simulated threads update failure');
        END;
      `);

      const batchFailRes = await worker.fetch(
        authedRequest(auth, "PATCH", "/api/threads/thr_atomic/export-git/head", {
          repoName: "atomic-repo",
          headSha: "2222222222222222222222222222222222222222",
          contentSha256: "atomic_content_hash",
        }),
        auth.env,
      );
      expect(batchFailRes.status).toBe(500);

      const repoAfterFail = testDb.sqlite
        .prepare(`SELECT status, head_sha FROM exported_repos WHERE repo_name = 'atomic-repo'`)
        .get() as { status: string; head_sha: string | null };
      expect(repoAfterFail.status).toBe("pending_push");
      expect(repoAfterFail.head_sha).toBeNull();

      const threadAfterFail = testDb.sqlite
        .prepare(`SELECT last_export_hash FROM threads WHERE id = 'thr_atomic'`)
        .get() as { last_export_hash: string };
      expect(threadAfterFail.last_export_hash).toBe("original_hash");
    } finally {
      testDb.close();
    }
  });
});

describe("workspace thread expiry enforcement", () => {
  it("blocks GET, PATCH, search, turn, export-git/prepare, and export-git/head on expired threads while allowing re-import and DELETE", async () => {
    const testDb = createSqliteD1Harness();
    try {
      const auth = await seedAuthenticatedUser(testDb);
      const now = Date.now();
      const expiredAt = now - 60_000;
      const importPayload = {
        title: "Imported Expired",
        mode: "guided_chat",
        messages: [{ role: "user", contentText: "retentioncheckmarker" }],
      };
      const importHash = await sha256Hex(JSON.stringify(importPayload));

      testDb.sqlite
        .prepare(
          `INSERT INTO threads (id, user_id, title, title_source, mode, import_hash, last_activity_at, expires_at, created_at)
           VALUES ('thr_expired', ?, 'Expired Thread', 'manual', 'guided_chat', ?, ?, ?, ?)`,
        )
        .run(auth.userId, importHash, expiredAt, expiredAt, expiredAt - 10_000);

      testDb.sqlite
        .prepare(
          `INSERT INTO messages (id, thread_id, role, content_text, token_estimate, created_at)
           VALUES ('msg_exp', 'thr_expired', 'user', 'retentioncheckmarker', 3, ?)`,
        )
        .run(expiredAt - 5_000);

      // List hides expired thread.
      const listRes = await worker.fetch(authedRequest(auth, "GET", "/api/threads"), auth.env);
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as { data: unknown[] };
      expect(listJson.data).toEqual([]);

      // Direct GET -> 404.
      const getRes = await worker.fetch(authedRequest(auth, "GET", "/api/threads/thr_expired"), auth.env);
      expect(getRes.status).toBe(404);
      expect(((await getRes.json()) as { responseCode: string }).responseCode).toBe("THREAD_NOT_FOUND");

      // PATCH -> 404 and does NOT resurrect expires_at.
      const patchRes = await worker.fetch(
        authedRequest(auth, "PATCH", "/api/threads/thr_expired", { title: "Resurrected" }),
        auth.env,
      );
      expect(patchRes.status).toBe(404);
      const rowAfterPatch = testDb.sqlite
        .prepare(`SELECT expires_at, title FROM threads WHERE id = 'thr_expired'`)
        .get() as { expires_at: number; title: string };
      expect(rowAfterPatch.expires_at).toBe(expiredAt);
      expect(rowAfterPatch.title).toBe("Expired Thread");

      // Transcript search -> 404.
      const searchRes = await worker.fetch(
        authedRequest(auth, "GET", "/api/threads/thr_expired/transcript/search?q=retentioncheckmarker"),
        auth.env,
      );
      expect(searchRes.status).toBe(404);

      // Turn -> 404.
      const turnRes = await worker.fetch(
        authedRequest(auth, "POST", "/api/threads/thr_expired/turn", { message: "hello" }),
        auth.env,
      );
      expect(turnRes.status).toBe(404);

      // Export prepare -> 404.
      const prepRes = await worker.fetch(
        authedRequest(auth, "POST", "/api/threads/thr_expired/export-git/prepare", {
          files: [{ path: "notes/a.md", content: "ok" }],
        }),
        auth.env,
      );
      expect(prepRes.status).toBe(404);

      // Export head -> 404.
      const headRes = await worker.fetch(
        authedRequest(auth, "PATCH", "/api/threads/thr_expired/export-git/head", {
          repoName: "prismoar-repo",
          headSha: "0123456789abcdef0123456789abcdef01234567",
          contentSha256: "abc123",
        }),
        auth.env,
      );
      expect(headRes.status).toBe(404);

      // Re-importing the same JSON creates a fresh thread instead of deduplicating to the expired one.
      const importRes = await worker.fetch(
        authedRequest(auth, "POST", "/api/threads/import-json", importPayload),
        auth.env,
      );
      expect(importRes.status).toBe(201);
      const importJson = (await importRes.json()) as { data: { id: string; deduplicated: boolean } };
      expect(importJson.data.deduplicated).toBe(false);
      expect(importJson.data.id).not.toBe("thr_expired");

      // Manual DELETE still succeeds on expired threads.
      const delRes = await worker.fetch(
        authedRequest(auth, "DELETE", "/api/threads/thr_expired"),
        auth.env,
      );
      expect(delRes.status).toBe(200);
    } finally {
      testDb.close();
    }
  });
});
