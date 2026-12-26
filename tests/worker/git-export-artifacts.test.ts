import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../../src/worker/crypto.js";
import type { AppEnv } from "../../src/worker/env.js";
import worker from "../../src/worker/index.js";
import { createSqliteD1Harness } from "./helpers/sqlite-d1.js";

const ORIGIN = "https://prismoar.example.com";

async function seedThread() {
  const harness = createSqliteD1Harness();
  const now = Date.now();
  const rawSession = "artifacts_test_session_0001";
  const rawCsrf = "artifacts_test_csrf_0001";
  const [tokenHash, csrfHash] = await Promise.all([sha256Hex(rawSession), sha256Hex(rawCsrf)]);
  harness.sqlite
    .prepare(`INSERT INTO users (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)`)
    .run("usr_art", "Learner", now, now);
  harness.sqlite
    .prepare(`INSERT INTO sessions (token_hash, user_id, csrf_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run(tokenHash, "usr_art", csrfHash, now + 86_400_000, now);
  harness.sqlite
    .prepare(
      `INSERT INTO threads (id, user_id, title, title_source, mode, last_activity_at, expires_at, created_at)
       VALUES (?, ?, ?, 'manual', 'guided_chat', ?, ?, ?)`,
    )
    .run("thr_art", "usr_art", "Snapshot Test", now, now + 86_400_000, now);

  return {
    harness,
    headers: {
      "Content-Type": "application/json",
      Origin: ORIGIN,
      Cookie: `__Host-session=${rawSession}; __Host-csrf=${rawCsrf}`,
      "X-CSRF-Token": rawCsrf,
    },
  };
}

describe("POST /api/threads/:id/export-git/prepare with Artifacts binding", () => {
  it("creates an Artifacts repository and returns remoteUrl + cloneToken without storing token in D1", async () => {
    const { harness, headers } = await seedThread();
    try {
      const createMock = vi.fn(async (name: string) => ({
        id: "repo_123",
        name,
        description: "PrismOar thread snapshot (expires in 24h)",
        defaultBranch: "main",
        remote: `https://git.artifacts.cloudflare.net/default/${name}.git`,
        token: "tok_ephemeral_secret?expires=1799999999",
      }));
      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        ARTIFACTS: { create: createMock } as unknown as Artifacts,
      };
      const res = await worker.fetch(
        new Request(`${ORIGIN}/api/threads/thr_art/export-git/prepare`, {
          method: "POST",
          headers,
          body: JSON.stringify({ files: [{ path: "README.md", content: "# Hello" }] }),
        }),
        env,
      );
      expect(res.status).toBe(200);
      expect(createMock).toHaveBeenCalledTimes(1);
      const body = (await res.json()) as {
        data: { changed: boolean; repoName: string; remoteUrl?: string; cloneToken?: string };
      };
      expect(body.data.changed).toBe(true);
      expect(body.data.remoteUrl).toBe(
        `https://git.artifacts.cloudflare.net/default/${body.data.repoName}.git`,
      );
      expect(body.data.cloneToken).toBe("tok_ephemeral_secret?expires=1799999999");

      const row = harness.sqlite
        .prepare(`SELECT repo_name, status FROM exported_repos WHERE repo_name = ?`)
        .get(body.data.repoName) as { repo_name: string; status: string } | undefined;
      expect(row?.status).toBe("pending_push");
    } finally {
      harness.close();
    }
  });

  it("rolls back pending_push D1 row when Artifacts.create fails", async () => {
    const { harness, headers } = await seedThread();
    try {
      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        ARTIFACTS: {
          create: vi.fn(async () => {
            throw Object.assign(new Error("boom"), { code: "UPSTREAM_UNAVAILABLE" });
          }),
        } as unknown as Artifacts,
      };
      const res = await worker.fetch(
        new Request(`${ORIGIN}/api/threads/thr_art/export-git/prepare`, {
          method: "POST",
          headers,
          body: JSON.stringify({ files: [{ path: "README.md", content: "# Hello" }] }),
        }),
        env,
      );
      expect(res.status).toBe(502);
      const countRow = harness.sqlite
        .prepare(`SELECT COUNT(*) AS cnt FROM exported_repos WHERE user_id = 'usr_art'`)
        .get() as { cnt: number };
      expect(countRow.cnt).toBe(0);
    } finally {
      harness.close();
    }
  });
});
