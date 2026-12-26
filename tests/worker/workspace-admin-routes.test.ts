import { describe, expect, it, vi } from "vitest";
import type { AppEnv } from "../../src/worker/env.js";
import worker from "../../src/worker/index.js";
import {
  buildAuthHeaders,
  createSqliteD1,
  seedUserSession,
} from "./helpers/sqlite-d1.js";

function makeEnv(db: D1Database, overrides: Partial<AppEnv> = {}): AppEnv {
  return {
    DB: db,
    APP_ORIGIN: "https://prismoar.example.com",
    SARVAM_API_KEY: "test-hosted-key",
    HOSTED_AI_BASE_URL: "https://api.sarvam.ai/v2",
    ...overrides,
  };
}

describe("workspace & admin route protection", () => {
  it("rejects unauthenticated requests to workspace and admin endpoints", async () => {
    const paths: Array<{ method: string; path: string }> = [
      { method: "GET", path: "/api/threads" },
      { method: "POST", path: "/api/threads" },
      { method: "GET", path: "/api/me/credits" },
      { method: "GET", path: "/api/me/preferences" },
      { method: "GET", path: "/api/me/identities" },
      { method: "GET", path: "/api/me/audit-logs" },
      { method: "GET", path: "/api/admin/prompts" },
      { method: "GET", path: "/api/admin/settings" },
      { method: "GET", path: "/api/admin/secrets" },
      { method: "GET", path: "/api/admin/observability/destinations" },
      { method: "GET", path: "/api/admin/audit-logs" },
      { method: "GET", path: "/api/admin/admins" },
    ];

    for (const item of paths) {
      const res = await worker.fetch(
        new Request(`https://prismoar.example.com${item.path}`, {
          method: item.method,
        }),
      );
      expect(res.status, `${item.method} ${item.path}`).toBe(401);
      const body = (await res.json()) as { success: boolean; responseCode: string };
      expect(body.success).toBe(false);
      expect(body.responseCode).toBe("UNAUTHENTICATED");
    }
  });
});

describe("authenticated workspace route state guards and idempotency", () => {
  it("enforces D1 Idempotency-Key replay and 422 mismatch on POST /api/threads and sanitizes rename/import titles", async () => {
    const db = createSqliteD1();
    try {
      const env = makeEnv(db);
      const session = await seedUserSession(db);
      const idemKey = "11111111-1111-4111-8111-111111111111";

      const createPayload = JSON.stringify({ mode: "diagnose" });
      const r1 = await worker.fetch(
        new Request("https://prismoar.example.com/api/threads", {
          method: "POST",
          headers: buildAuthHeaders(session, { "Idempotency-Key": idemKey }),
          body: createPayload,
        }),
        env,
      );
      expect(r1.status).toBe(201);
      const body1 = (await r1.json()) as { data: { id: string } };

      const r2 = await worker.fetch(
        new Request("https://prismoar.example.com/api/threads", {
          method: "POST",
          headers: buildAuthHeaders(session, { "Idempotency-Key": idemKey }),
          body: createPayload,
        }),
        env,
      );
      expect(r2.status).toBe(201);
      const body2 = (await r2.json()) as { data: { id: string } };
      expect(body2.data.id).toBe(body1.data.id);

      const mismatch = await worker.fetch(
        new Request("https://prismoar.example.com/api/threads", {
          method: "POST",
          headers: buildAuthHeaders(session, { "Idempotency-Key": idemKey }),
          body: JSON.stringify({ mode: "quest" }),
        }),
        env,
      );
      expect(mismatch.status).toBe(422);
      const mismatchBody = (await mismatch.json()) as { responseCode: string };
      expect(mismatchBody.responseCode).toBe("IDEMPOTENCY_KEY_REUSED");

      // Manual rename strips emoji sequences.
      const renameRes = await worker.fetch(
        new Request(`https://prismoar.example.com/api/threads/${body1.data.id}`, {
          method: "PATCH",
          headers: buildAuthHeaders(session),
          body: JSON.stringify({ title: "Edge \u{1F1FA}\u{1F1F8} 1\u{FE0F}\u{20E3} Debug" }),
        }),
        env,
      );
      expect(renameRes.status).toBe(200);
      const afterRename = await db
        .prepare(`SELECT title, title_source FROM threads WHERE id = ?1`)
        .bind(body1.data.id)
        .first<{ title: string; title_source: string }>();
      expect(afterRename).toEqual({ title: "Edge Debug", title_source: "manual" });

      // Emoji-only rename preserves existing title.
      const emojiOnlyRes = await worker.fetch(
        new Request(`https://prismoar.example.com/api/threads/${body1.data.id}`, {
          method: "PATCH",
          headers: buildAuthHeaders(session),
          body: JSON.stringify({ title: "\u{1F680}\u{1F1FA}\u{1F1F8}1\u{FE0F}\u{20E3}" }),
        }),
        env,
      );
      expect(emojiOnlyRes.status).toBe(200);
      const afterEmojiRename = await db
        .prepare(`SELECT title FROM threads WHERE id = ?1`)
        .bind(body1.data.id)
        .first<{ title: string }>();
      expect(afterEmojiRename?.title).toBe("Edge Debug");

      // Thread import sanitizes emoji-only title to "Imported thread" and honors Idempotency-Key.
      const importKey = "22222222-2222-4222-8222-222222222222";
      const importPayload = JSON.stringify({
        title: "\u{1F1FA}\u{1F1F8}\u{1F3FD}1\u{FE0F}\u{20E3}",
        mode: "guided_chat",
        messages: [{ role: "user", contentText: "Hello imported thread" }],
      });
      const imp1 = await worker.fetch(
        new Request("https://prismoar.example.com/api/threads/import-json", {
          method: "POST",
          headers: buildAuthHeaders(session, { "Idempotency-Key": importKey }),
          body: importPayload,
        }),
        env,
      );
      expect(imp1.status).toBe(201);
      const impBody1 = (await imp1.json()) as { data: { id: string } };
      const importedRow = await db
        .prepare(`SELECT title FROM threads WHERE id = ?1`)
        .bind(impBody1.data.id)
        .first<{ title: string }>();
      expect(importedRow?.title).toBe("Imported thread");

      const imp2 = await worker.fetch(
        new Request("https://prismoar.example.com/api/threads/import-json", {
          method: "POST",
          headers: buildAuthHeaders(session, { "Idempotency-Key": importKey }),
          body: importPayload,
        }),
        env,
      );
      expect(imp2.status).toBe(201);
      const impBody2 = (await imp2.json()) as { data: { id: string } };
      expect(impBody2.data.id).toBe(impBody1.data.id);
    } finally {
      db.close();
    }
  });

  it("preserves concurrent manual rename during auto-title, settles credits once, and replays turn via Idempotency-Key", async () => {
    const db = createSqliteD1();
    try {
      const env = makeEnv(db);
      const session = await seedUserSession(db);

      const createRes = await worker.fetch(
        new Request("https://prismoar.example.com/api/threads", {
          method: "POST",
          headers: buildAuthHeaders(session),
          body: JSON.stringify({ mode: "diagnose" }),
        }),
        env,
      );
      const created = (await createRes.json()) as { data: { id: string } };
      const threadId = created.data.id;

      let aiCalls = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        aiCalls += 1;
        if (aiCalls === 1) {
          return new Response(
            JSON.stringify({
              model: "sarvam-105b",
              choices: [{ message: { content: "Check D1 query bounds first." } }],
              usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        // Simulate a concurrent manual rename happening while title generation runs.
        await db
          .prepare(`UPDATE threads SET title = 'My Manual Title', title_source = 'manual' WHERE id = ?1`)
          .bind(threadId)
          .run();
        return new Response(
          JSON.stringify({
            model: "sarvam-105b",
            choices: [{ message: { content: "Auto Generated Title" } }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      });

      const turnKey = "33333333-3333-4333-8333-333333333333";
      const turnBody = JSON.stringify({ message: "Why is my Worker hitting CPU limits?" });

      const turn1 = await worker.fetch(
        new Request(`https://prismoar.example.com/api/threads/${threadId}/turn`, {
          method: "POST",
          headers: buildAuthHeaders(session, { "Idempotency-Key": turnKey }),
          body: turnBody,
        }),
        env,
      );
      expect(turn1.status).toBe(200);
      const turnJson1 = (await turn1.json()) as {
        data: { title: string; titleSource: string; assistantMessage: { id: string } };
      };
      expect(turnJson1.data.title).toBe("My Manual Title");
      expect(turnJson1.data.titleSource).toBe("manual");

      const threadRow = await db
        .prepare(`SELECT title, title_source FROM threads WHERE id = ?1`)
        .bind(threadId)
        .first<{ title: string; title_source: string }>();
      expect(threadRow).toEqual({ title: "My Manual Title", title_source: "manual" });

      // Idempotent retry replays stored envelope without extra AI calls or credit charges.
      const turn2 = await worker.fetch(
        new Request(`https://prismoar.example.com/api/threads/${threadId}/turn`, {
          method: "POST",
          headers: buildAuthHeaders(session, { "Idempotency-Key": turnKey }),
          body: turnBody,
        }),
        env,
      );
      expect(turn2.status).toBe(200);
      const turnJson2 = (await turn2.json()) as {
        data: { assistantMessage: { id: string } };
      };
      expect(turnJson2.data.assistantMessage.id).toBe(turnJson1.data.assistantMessage.id);
      expect(aiCalls).toBe(2);

      const bal = await db
        .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = ?1`)
        .bind(session.userId)
        .first<{ spent_inr: number; reserved_inr: number }>();
      expect(bal?.reserved_inr).toBeCloseTo(0, 5);
      expect((bal?.spent_inr ?? 0)).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  it("enforces EXPORT_EXPIRED, HEAD_CONFLICT, and idempotent no-op on PATCH /api/threads/:id/export-git/head", async () => {
    const db = createSqliteD1();
    try {
      const env = makeEnv(db);
      const session = await seedUserSession(db);
      const now = Date.now();

      await db.batch([
        db
          .prepare(
            `INSERT INTO threads (id, user_id, title, title_source, mode, last_activity_at, expires_at, created_at)
             VALUES ('thr_git', ?1, 'Git Thread', 'manual', 'guided_chat', ?2, ?3, ?2)`,
          )
          .bind(session.userId, now, now + 86_400_000),
        db
          .prepare(
            `INSERT INTO exported_repos (repo_name, user_id, thread_id, branch, head_sha, content_sha256, status, created_at, expires_at)
             VALUES ('repo_active', ?1, 'thr_git', 'main', NULL, 'hash_1', 'pending_push', ?2, ?3)`,
          )
          .bind(session.userId, now, now + 86_400_000),
        db
          .prepare(
            `INSERT INTO exported_repos (repo_name, user_id, thread_id, branch, head_sha, content_sha256, status, created_at, expires_at)
             VALUES ('repo_expired', ?1, 'thr_git', 'main', 'sha_old', 'hash_old', 'expired', ?2, ?3)`,
          )
          .bind(session.userId, now - 100_000, now - 1_000),
      ]);

      // Expired repository rejected with 409 EXPORT_EXPIRED.
      const expRes = await worker.fetch(
        new Request("https://prismoar.example.com/api/threads/thr_git/export-git/head", {
          method: "PATCH",
          headers: buildAuthHeaders(session),
          body: JSON.stringify({
            repoName: "repo_expired",
            headSha: "sha_new",
            contentSha256: "hash_new",
          }),
        }),
        env,
      );
      expect(expRes.status).toBe(409);
      const expJson = (await expRes.json()) as { responseCode: string };
      expect(expJson.responseCode).toBe("EXPORT_EXPIRED");

      // Initial pending_push -> active with expected_prev_sha = null succeeds.
      const okRes = await worker.fetch(
        new Request("https://prismoar.example.com/api/threads/thr_git/export-git/head", {
          method: "PATCH",
          headers: buildAuthHeaders(session),
          body: JSON.stringify({
            repoName: "repo_active",
            headSha: "sha_1",
            contentSha256: "hash_1",
            expected_prev_sha: null,
          }),
        }),
        env,
      );
      expect(okRes.status).toBe(200);
      const okJson = (await okRes.json()) as { data: { noOp: boolean; status: string } };
      expect(okJson.data).toMatchObject({ status: "active", noOp: false });

      // Matching headSha returns idempotent no-op.
      const noopRes = await worker.fetch(
        new Request("https://prismoar.example.com/api/threads/thr_git/export-git/head", {
          method: "PATCH",
          headers: buildAuthHeaders(session),
          body: JSON.stringify({
            repoName: "repo_active",
            headSha: "sha_1",
            contentSha256: "hash_1",
          }),
        }),
        env,
      );
      expect(noopRes.status).toBe(200);
      const noopJson = (await noopRes.json()) as { data: { noOp: boolean } };
      expect(noopJson.data.noOp).toBe(true);

      // Mismatched expected_prev_sha returns 409 HEAD_CONFLICT.
      const conflictRes = await worker.fetch(
        new Request("https://prismoar.example.com/api/threads/thr_git/export-git/head", {
          method: "PATCH",
          headers: buildAuthHeaders(session),
          body: JSON.stringify({
            repoName: "repo_active",
            headSha: "sha_2",
            contentSha256: "hash_2",
            expected_prev_sha: "sha_stale",
          }),
        }),
        env,
      );
      expect(conflictRes.status).toBe(409);
      const conflictJson = (await conflictRes.json()) as { responseCode: string };
      expect(conflictJson.responseCode).toBe("HEAD_CONFLICT");
    } finally {
      db.close();
    }
  });
});

describe("identity unlink, admin removal, prompt publish, and View-As guards", () => {
  it("enforces identity unlink protection (409 LAST_IDENTITY_PROTECTED, 409 LAST_ADMIN_PROTECTED, and no-op audit suppression)", async () => {
    const db = createSqliteD1();
    try {
      const env = makeEnv(db);
      const admin = await seedUserSession(db, {
        provider: "github",
        providerUserId: "gh_only_admin",
        isAdmin: true,
      });

      // Missing provider returns 200 OK no-op without writing audit_logs.
      const absentRes = await worker.fetch(
        new Request("https://prismoar.example.com/api/me/identities/google", {
          method: "DELETE",
          headers: buildAuthHeaders(admin),
        }),
        env,
      );
      expect(absentRes.status).toBe(200);
      const absentJson = (await absentRes.json()) as { data: { unlinked: boolean; noOp: boolean } };
      expect(absentJson.data).toMatchObject({ unlinked: false, noOp: true });

      const auditAfterAbsent = await db
        .prepare(`SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'identity.unlink'`)
        .first<{ cnt: number }>();
      expect(auditAfterAbsent?.cnt).toBe(0);

      // Single identity cannot be unlinked -> 409 LAST_IDENTITY_PROTECTED.
      const lastIdRes = await worker.fetch(
        new Request("https://prismoar.example.com/api/me/identities/github", {
          method: "DELETE",
          headers: buildAuthHeaders(admin),
        }),
        env,
      );
      expect(lastIdRes.status).toBe(409);
      const lastIdJson = (await lastIdRes.json()) as { responseCode: string };
      expect(lastIdJson.responseCode).toBe("LAST_IDENTITY_PROTECTED");

      // Link a second non-admin provider (google) to the same user.
      await db
        .prepare(
          `INSERT INTO user_identities (provider, provider_user_id, user_id, profile_json, created_at)
           VALUES ('google', 'goog_secondary', ?1, '{}', ?2)`,
        )
        .bind(admin.userId, Date.now())
        .run();

      // Attempting to unlink github (sole reachable admin identity) -> 409 LAST_ADMIN_PROTECTED.
      const lastAdminRes = await worker.fetch(
        new Request("https://prismoar.example.com/api/me/identities/github", {
          method: "DELETE",
          headers: buildAuthHeaders(admin),
        }),
        env,
      );
      expect(lastAdminRes.status).toBe(409);
      const lastAdminJson = (await lastAdminRes.json()) as { responseCode: string };
      expect(lastAdminJson.responseCode).toBe("LAST_ADMIN_PROTECTED");

      // Unlinking the non-admin google identity succeeds and writes exactly 1 audit log.
      const okUnlink = await worker.fetch(
        new Request("https://prismoar.example.com/api/me/identities/google", {
          method: "DELETE",
          headers: buildAuthHeaders(admin),
        }),
        env,
      );
      expect(okUnlink.status).toBe(200);
      const auditAfterOk = await db
        .prepare(`SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'identity.unlink'`)
        .first<{ cnt: number }>();
      expect(auditAfterOk?.cnt).toBe(1);
    } finally {
      db.close();
    }
  });

  it("enforces admin removal guards, atomic prompt publish archiving, and idempotent View-As toggling", async () => {
    const db = createSqliteD1();
    try {
      const env = makeEnv(db);
      const admin = await seedUserSession(db, {
        provider: "github",
        providerUserId: "gh_root",
        isAdmin: true,
      });
      const regularUser = await seedUserSession(db, {
        provider: "google",
        providerUserId: "goog_user",
        isAdmin: false,
      });

      // Missing admin returns 200 OK no-op even when total allowlist count is 1, and skips audit log.
      const missingRes = await worker.fetch(
        new Request("https://prismoar.example.com/api/admin/admins/google/does_not_exist", {
          method: "DELETE",
          headers: buildAuthHeaders(admin),
        }),
        env,
      );
      expect(missingRes.status).toBe(200);
      const missingJson = (await missingRes.json()) as { data: { removed: boolean; noOp: boolean } };
      expect(missingJson.data).toMatchObject({ removed: false, noOp: true });

      const removeAuditCount0 = await db
        .prepare(`SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'admin.remove'`)
        .first<{ cnt: number }>();
      expect(removeAuditCount0?.cnt).toBe(0);

      // Removing last remaining admin returns 409 LAST_ADMIN_PROTECTED.
      const lastAdminRes = await worker.fetch(
        new Request("https://prismoar.example.com/api/admin/admins/github/gh_root", {
          method: "DELETE",
          headers: buildAuthHeaders(admin),
        }),
        env,
      );
      expect(lastAdminRes.status).toBe(409);
      const lastAdminJson = (await lastAdminRes.json()) as { responseCode: string };
      expect(lastAdminJson.responseCode).toBe("LAST_ADMIN_PROTECTED");

      // Add a second admin, then remove it -> 200 OK + audit log entry.
      await db
        .prepare(
          `INSERT INTO admin_allowlist (provider, provider_user_id, note, added_by, created_at)
           VALUES ('google', 'goog_admin_2', 'second', ?1, ?2)`,
        )
        .bind(admin.userId, Date.now())
        .run();

      const okRemove = await worker.fetch(
        new Request("https://prismoar.example.com/api/admin/admins/google/goog_admin_2", {
          method: "DELETE",
          headers: buildAuthHeaders(admin),
        }),
        env,
      );
      expect(okRemove.status).toBe(200);
      const removeAuditCount1 = await db
        .prepare(`SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'admin.remove'`)
        .first<{ cnt: number }>();
      expect(removeAuditCount1?.cnt).toBe(1);

      // Prompt publish archives prior published version atomically in one batch.
      const pubRes = await worker.fetch(
        new Request("https://prismoar.example.com/api/admin/prompts/chat.system/versions", {
          method: "POST",
          headers: buildAuthHeaders(admin),
          body: JSON.stringify({
            contentMd: "<role>Updated mentor prompt v2.</role>",
            changeSummary: "Tighten guidance",
            publish: true,
          }),
        }),
        env,
      );
      expect(pubRes.status).toBe(201);
      const publishedRows = await db
        .prepare(`SELECT id, status FROM prompt_versions WHERE prompt_slug = 'chat.system' ORDER BY version_number ASC`)
        .all<{ id: string; status: string }>();
      expect(publishedRows.results).toHaveLength(2);
      expect(publishedRows.results?.[0]?.status).toBe("archived");
      expect(publishedRows.results?.[1]?.status).toBe("published");

      // View-As: non-admin gets 403.
      const nonAdminViewAs = await worker.fetch(
        new Request("https://prismoar.example.com/api/admin/view-as", {
          method: "POST",
          headers: buildAuthHeaders(regularUser),
        }),
        env,
      );
      expect(nonAdminViewAs.status).toBe(403);

      // Admin calling POST /api/admin/view-as twice succeeds idempotently (200 OK both times).
      const va1 = await worker.fetch(
        new Request("https://prismoar.example.com/api/admin/view-as", {
          method: "POST",
          headers: buildAuthHeaders(admin),
        }),
        env,
      );
      expect(va1.status).toBe(200);

      const va2 = await worker.fetch(
        new Request("https://prismoar.example.com/api/admin/view-as", {
          method: "POST",
          headers: buildAuthHeaders(admin),
        }),
        env,
      );
      expect(va2.status).toBe(200);

      // While in View-As-User mode, admin console routes still return 403 FORBIDDEN.
      const blockedAdmin = await worker.fetch(
        new Request("https://prismoar.example.com/api/admin/prompts", {
          method: "GET",
          headers: buildAuthHeaders(admin),
        }),
        env,
      );
      expect(blockedAdmin.status).toBe(403);

      // Exiting View-As restores admin access.
      const exitRes = await worker.fetch(
        new Request("https://prismoar.example.com/api/admin/view-as/exit", {
          method: "POST",
          headers: buildAuthHeaders(admin),
        }),
        env,
      );
      expect(exitRes.status).toBe(200);

      const restoredAdmin = await worker.fetch(
        new Request("https://prismoar.example.com/api/admin/prompts", {
          method: "GET",
          headers: buildAuthHeaders(admin),
        }),
        env,
      );
      expect(restoredAdmin.status).toBe(200);
    } finally {
      db.close();
    }
  });
});
