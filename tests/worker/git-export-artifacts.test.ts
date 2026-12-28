import { afterEach, describe, expect, it, vi } from "vitest";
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
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("creates repo, pushes initial commit, swaps to read-only token, and marks active in D1", async () => {
    const { harness, headers } = await seedThread();
    try {
      globalThis.fetch = vi.fn<typeof fetch>(async (url) => {
        expect(String(url)).toMatch(/\/git-receive-pack$/);
        return new Response("000eunpack ok\n0017ok refs/heads/main\n0000", { status: 200 });
      });

      const revokeMock = vi.fn(async () => true);
      const createTokenMock = vi.fn(async () => ({
        id: "tok_read_1",
        plaintext: "tok_readonly_secret?expires=1799999999",
        scope: "read" as const,
        expiresAt: "2027-01-01T00:00:00Z",
      }));
      const disposeMock = vi.fn();
      const createMock = vi.fn(async (name: string) => ({
        id: "repo_123",
        name,
        description: "PrismOar thread snapshot (expires in 24h)",
        defaultBranch: "main",
        remote: `https://git.artifacts.cloudflare.net/default/${name}.git`,
        token: "tok_write_secret?expires=1799999999",
      }));
      const getMock = vi.fn(async () => ({
        createToken: createTokenMock,
        revokeToken: revokeMock,
        [Symbol.dispose]: disposeMock,
      }));
      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        ARTIFACTS: { create: createMock, get: getMock } as unknown as Artifacts,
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
      expect(createTokenMock).toHaveBeenCalledWith("read", 86_400);
      expect(revokeMock).toHaveBeenCalledWith("tok_write_secret?expires=1799999999");
      expect(disposeMock).toHaveBeenCalledTimes(1);

      const body = (await res.json()) as {
        data: {
          changed: boolean;
          repoName: string;
          status: string;
          headSha: string;
          remoteUrl?: string;
          cloneToken?: string;
        };
      };
      expect(body.data.changed).toBe(true);
      expect(body.data.status).toBe("active");
      expect(body.data.headSha).toMatch(/^[0-9a-f]{40}$/);
      expect(body.data.remoteUrl).toBe(
        `https://git.artifacts.cloudflare.net/default/${body.data.repoName}.git`,
      );
      expect(body.data.cloneToken).toBe("tok_readonly_secret?expires=1799999999");

      const row = harness.sqlite
        .prepare(`SELECT status, head_sha FROM exported_repos WHERE repo_name = ?`)
        .get(body.data.repoName) as { status: string; head_sha: string } | undefined;
      expect(row).toEqual({ status: "active", head_sha: body.data.headSha });
    } finally {
      harness.close();
    }
  });

  it("rolls back pending_push D1 row and deletes repo when push fails", async () => {
    const { harness, headers } = await seedThread();
    try {
      globalThis.fetch = vi.fn<typeof fetch>(async () => new Response("error", { status: 500 }));
      const deleteMock = vi.fn(async () => undefined);
      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        ARTIFACTS: {
          create: vi.fn(async (name: string) => ({
            id: "repo_fail",
            name,
            description: null,
            defaultBranch: "main",
            remote: `https://git.artifacts.cloudflare.net/default/${name}.git`,
            token: "tok_write_fail",
          })),
          delete: deleteMock,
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
      expect(deleteMock).toHaveBeenCalledTimes(1);
      const countRow = harness.sqlite
        .prepare(`SELECT COUNT(*) AS cnt FROM exported_repos WHERE user_id = 'usr_art'`)
        .get() as { cnt: number };
      expect(countRow.cnt).toBe(0);
    } finally {
      harness.close();
    }
  });

  it("fails closed with 502, rolls back D1, and deletes repo when ARTIFACTS.get throws", async () => {
    const { harness, headers } = await seedThread();
    try {
      const writeTokenMarker = "tok_write_secret_get_fail";
      globalThis.fetch = vi.fn<typeof fetch>(async () =>
        new Response("000eunpack ok\n0017ok refs/heads/main\n0000", { status: 200 }),
      );
      const deleteMock = vi.fn(async () => undefined);
      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        ARTIFACTS: {
          create: vi.fn(async (name: string) => ({
            id: "repo_get_fail",
            name,
            description: null,
            defaultBranch: "main",
            remote: `https://git.artifacts.cloudflare.net/default/${name}.git`,
            token: writeTokenMarker,
          })),
          get: vi.fn(async () => {
            throw new Error("Simulated transient Artifacts get failure");
          }),
          delete: deleteMock,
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
      const rawText = await res.text();
      expect(rawText).not.toContain(writeTokenMarker);
      const body = JSON.parse(rawText) as { responseCode?: string; data?: { cloneToken?: string } | null };
      expect(body.responseCode).toBe("ARTIFACTS_CREATE_FAILED");
      expect(body.data?.cloneToken).not.toBe(writeTokenMarker);
      expect(deleteMock).toHaveBeenCalledTimes(1);

      const countRow = harness.sqlite
        .prepare(`SELECT COUNT(*) AS cnt FROM exported_repos WHERE user_id = 'usr_art'`)
        .get() as { cnt: number };
      expect(countRow.cnt).toBe(0);

      const threadRow = harness.sqlite
        .prepare(`SELECT last_export_hash FROM threads WHERE id = 'thr_art'`)
        .get() as { last_export_hash: string | null };
      expect(threadRow.last_export_hash).toBeNull();
    } finally {
      harness.close();
    }
  });

  it("fails closed with 502, rolls back D1, and deletes repo when createToken('read') throws", async () => {
    const { harness, headers } = await seedThread();
    try {
      const writeTokenMarker = "tok_write_secret_create_token_fail";
      globalThis.fetch = vi.fn<typeof fetch>(async () =>
        new Response("000eunpack ok\n0017ok refs/heads/main\n0000", { status: 200 }),
      );
      const deleteMock = vi.fn(async () => undefined);
      const disposeMock = vi.fn();
      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        ARTIFACTS: {
          create: vi.fn(async (name: string) => ({
            id: "repo_tok_fail",
            name,
            description: null,
            defaultBranch: "main",
            remote: `https://git.artifacts.cloudflare.net/default/${name}.git`,
            token: writeTokenMarker,
          })),
          get: vi.fn(async () => ({
            createToken: vi.fn(async () => {
              throw new Error("Simulated transient Artifacts createToken failure");
            }),
            revokeToken: vi.fn(async () => true),
            [Symbol.dispose]: disposeMock,
          })),
          delete: deleteMock,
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
      const rawText = await res.text();
      expect(rawText).not.toContain(writeTokenMarker);
      const body = JSON.parse(rawText) as { responseCode?: string; data?: { cloneToken?: string } | null };
      expect(body.responseCode).toBe("ARTIFACTS_CREATE_FAILED");
      expect(body.data?.cloneToken).not.toBe(writeTokenMarker);
      expect(disposeMock).toHaveBeenCalledTimes(1);
      expect(deleteMock).toHaveBeenCalledTimes(1);

      const countRow = harness.sqlite
        .prepare(`SELECT COUNT(*) AS cnt FROM exported_repos WHERE user_id = 'usr_art'`)
        .get() as { cnt: number };
      expect(countRow.cnt).toBe(0);

      const threadRow = harness.sqlite
        .prepare(`SELECT last_export_hash FROM threads WHERE id = 'thr_art'`)
        .get() as { last_export_hash: string | null };
      expect(threadRow.last_export_hash).toBeNull();
    } finally {
      harness.close();
    }
  });

  it("fails closed with 502, rolls back D1, and deletes repo when revokeToken rejects or returns false", async () => {
    for (const mode of ["reject", "false"] as const) {
      const { harness, headers } = await seedThread();
      try {
        const writeTokenMarker = `tok_write_secret_revoke_${mode}`;
        globalThis.fetch = vi.fn<typeof fetch>(async () =>
          new Response("000eunpack ok\n0017ok refs/heads/main\n0000", { status: 200 }),
        );
        const deleteMock = vi.fn(async () => undefined);
        const disposeMock = vi.fn();
        const env: AppEnv = {
          DB: harness.db,
          APP_ORIGIN: ORIGIN,
          ARTIFACTS: {
            create: vi.fn(async (name: string) => ({
              id: `repo_revoke_${mode}`,
              name,
              description: null,
              defaultBranch: "main",
              remote: `https://git.artifacts.cloudflare.net/default/${name}.git`,
              token: writeTokenMarker,
            })),
            get: vi.fn(async () => ({
              createToken: vi.fn(async () => ({
                id: "tok_read_2",
                plaintext: "tok_readonly_unused",
                scope: "read" as const,
                expiresAt: "2027-01-01T00:00:00Z",
              })),
              revokeToken: vi.fn(async () => {
                if (mode === "reject") {
                  throw new Error("Simulated transient Artifacts revokeToken failure");
                }
                return false;
              }),
              [Symbol.dispose]: disposeMock,
            })),
            delete: deleteMock,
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
        const rawText = await res.text();
        expect(rawText).not.toContain(writeTokenMarker);
        const body = JSON.parse(rawText) as { responseCode?: string; data?: { cloneToken?: string } | null };
        expect(body.responseCode).toBe("ARTIFACTS_CREATE_FAILED");
        expect(body.data?.cloneToken).not.toBe(writeTokenMarker);
        expect(disposeMock).toHaveBeenCalledTimes(1);
        expect(deleteMock).toHaveBeenCalledTimes(1);

        const countRow = harness.sqlite
          .prepare(`SELECT COUNT(*) AS cnt FROM exported_repos WHERE user_id = 'usr_art'`)
          .get() as { cnt: number };
        expect(countRow.cnt).toBe(0);

        const threadRow = harness.sqlite
          .prepare(`SELECT last_export_hash FROM threads WHERE id = 'thr_art'`)
          .get() as { last_export_hash: string | null };
        expect(threadRow.last_export_hash).toBeNull();
      } finally {
        harness.close();
      }
    }
  });

  it("rejects deeply nested, overly long, excessive directory, and colliding paths with HTTP 400 before ARTIFACTS.create", async () => {
    const { harness, headers } = await seedThread();
    try {
      const createMock = vi.fn();
      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        ARTIFACTS: { create: createMock } as unknown as Artifacts,
      };

      const invalidPayloads: readonly { label: string; files: readonly { path: string; content: string }[] }[] = [
        {
          label: "15000-segment deep path",
          files: [{ path: `${"a/".repeat(15_000)}note.md`, content: "hello" }],
        },
        {
          label: "overly long path",
          files: [{ path: `${"a".repeat(254)}.md`, content: "hello" }],
        },
        {
          label: "too many unique directories",
          files: Array.from({ length: 11 }, (_, idx) => ({
            path: `g${idx}/a/b/note.md`,
            content: `file ${idx}`,
          })),
        },
        {
          label: "file/dir prefix collision",
          files: [
            { path: "notes.md", content: "top" },
            { path: "notes.md/child.md", content: "nested" },
          ],
        },
      ];

      for (const payload of invalidPayloads) {
        const res = await worker.fetch(
          new Request(`${ORIGIN}/api/threads/thr_art/export-git/prepare`, {
            method: "POST",
            headers,
            body: JSON.stringify({ files: payload.files }),
          }),
          env,
        );
        expect(res.status, payload.label).toBe(400);
        const body = (await res.json()) as { responseCode?: string };
        expect(body.responseCode, payload.label).toBe("INVALID_EXPORT_PATH");
      }

      expect(createMock).not.toHaveBeenCalled();
    } finally {
      harness.close();
    }
  });

  it("allows valid shallow nested paths through Artifacts export", async () => {
    const { harness, headers } = await seedThread();
    try {
      globalThis.fetch = vi.fn<typeof fetch>(async () =>
        new Response("000eunpack ok\n0017ok refs/heads/main\n0000", { status: 200 }),
      );
      const createMock = vi.fn(async (name: string) => ({
        id: "repo_shallow",
        name,
        description: "PrismOar thread snapshot (expires in 24h)",
        defaultBranch: "main",
        remote: `https://git.artifacts.cloudflare.net/default/${name}.git`,
        token: "tok_write_shallow",
      }));
      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        ARTIFACTS: {
          create: createMock,
          get: vi.fn(async () => ({
            createToken: vi.fn(async () => ({
              id: "tok_read_shallow",
              plaintext: "tok_readonly_shallow",
              scope: "read" as const,
              expiresAt: "2027-01-01T00:00:00Z",
            })),
            revokeToken: vi.fn(async () => true),
          })),
        } as unknown as Artifacts,
      };
      const res = await worker.fetch(
        new Request(`${ORIGIN}/api/threads/thr_art/export-git/prepare`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            files: [
              { path: "README.md", content: "# Root" },
              { path: "notes/week1/summary.md", content: "## Week 1" },
            ],
          }),
        }),
        env,
      );
      expect(res.status).toBe(200);
      expect(createMock).toHaveBeenCalledTimes(1);
    } finally {
      harness.close();
    }
  });

  it("returns 404 without cloneToken, cleans up D1, and deletes Artifacts repo if thread is deleted during push", async () => {
    const { harness, headers } = await seedThread();
    try {
      const readTokenMarker = "tok_readonly_leaked_on_delete";
      globalThis.fetch = vi.fn<typeof fetch>(async () => {
        harness.sqlite.prepare(`DELETE FROM threads WHERE id = 'thr_art'`).run();
        return new Response("000eunpack ok\n0017ok refs/heads/main\n0000", { status: 200 });
      });
      const deleteMock = vi.fn(async () => undefined);
      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        ARTIFACTS: {
          create: vi.fn(async (name: string) => ({
            id: "repo_del_race",
            name,
            description: "PrismOar thread snapshot (expires in 24h)",
            defaultBranch: "main",
            remote: `https://git.artifacts.cloudflare.net/default/${name}.git`,
            token: "tok_write_del_race",
          })),
          get: vi.fn(async () => ({
            createToken: vi.fn(async () => ({
              id: "tok_read_del_race",
              plaintext: readTokenMarker,
              scope: "read" as const,
              expiresAt: "2027-01-01T00:00:00Z",
            })),
            revokeToken: vi.fn(async () => true),
          })),
          delete: deleteMock,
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
      expect(res.status).toBe(404);
      const rawText = await res.text();
      expect(rawText).not.toContain(readTokenMarker);
      const body = JSON.parse(rawText) as {
        success: boolean;
        responseCode?: string;
        data?: { cloneToken?: string } | null;
      };
      expect(body.success).toBe(false);
      expect(body.responseCode).toBe("THREAD_NOT_FOUND");
      expect(body.data).toBeNull();
      expect(deleteMock).toHaveBeenCalledTimes(1);

      const countRow = harness.sqlite
        .prepare(`SELECT COUNT(*) AS cnt FROM exported_repos WHERE user_id = 'usr_art'`)
        .get() as { cnt: number };
      expect(countRow.cnt).toBe(0);
    } finally {
      harness.close();
    }
  });

  it("returns 404 without cloneToken, cleans up D1, and deletes Artifacts repo if thread expires during push", async () => {
    const { harness, headers } = await seedThread();
    try {
      const readTokenMarker = "tok_readonly_leaked_on_expiry";
      globalThis.fetch = vi.fn<typeof fetch>(async () => {
        harness.sqlite
          .prepare(`UPDATE threads SET expires_at = ? WHERE id = 'thr_art'`)
          .run(Date.now() - 10_000);
        return new Response("000eunpack ok\n0017ok refs/heads/main\n0000", { status: 200 });
      });
      const deleteMock = vi.fn(async () => undefined);
      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        ARTIFACTS: {
          create: vi.fn(async (name: string) => ({
            id: "repo_exp_race",
            name,
            description: "PrismOar thread snapshot (expires in 24h)",
            defaultBranch: "main",
            remote: `https://git.artifacts.cloudflare.net/default/${name}.git`,
            token: "tok_write_exp_race",
          })),
          get: vi.fn(async () => ({
            createToken: vi.fn(async () => ({
              id: "tok_read_exp_race",
              plaintext: readTokenMarker,
              scope: "read" as const,
              expiresAt: "2027-01-01T00:00:00Z",
            })),
            revokeToken: vi.fn(async () => true),
          })),
          delete: deleteMock,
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
      expect(res.status).toBe(404);
      const rawText = await res.text();
      expect(rawText).not.toContain(readTokenMarker);
      const body = JSON.parse(rawText) as {
        success: boolean;
        responseCode?: string;
        data?: { cloneToken?: string } | null;
      };
      expect(body.success).toBe(false);
      expect(body.responseCode).toBe("THREAD_NOT_FOUND");
      expect(body.data).toBeNull();
      expect(deleteMock).toHaveBeenCalledTimes(1);

      const countRow = harness.sqlite
        .prepare(`SELECT COUNT(*) AS cnt FROM exported_repos WHERE user_id = 'usr_art'`)
        .get() as { cnt: number };
      expect(countRow.cnt).toBe(0);

      const threadRow = harness.sqlite
        .prepare(`SELECT last_export_hash FROM threads WHERE id = 'thr_art'`)
        .get() as { last_export_hash: string | null };
      expect(threadRow.last_export_hash).toBeNull();
    } finally {
      harness.close();
    }
  });
});
