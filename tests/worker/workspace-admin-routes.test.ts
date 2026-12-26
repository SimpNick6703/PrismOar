import { describe, expect, it } from "vitest";
import type { ApiEnvelope } from "../../src/shared/api-envelope.js";
import { sha256Hex } from "../../src/worker/crypto.js";
import worker from "../../src/worker/index.js";

function createAdminSessionDb(sessionTokenHash: string, csrfHash: string): D1Database {
  const futureExpiry = Date.now() + 60_000;
  const mockDb = {
    prepare(query: string) {
      return {
        bind(..._values: unknown[]) {
          return {
            async first<T>(): Promise<T | null> {
              if (query.includes("FROM sessions")) {
                return {
                  token_hash: sessionTokenHash,
                  user_id: "usr_admin",
                  csrf_hash: csrfHash,
                  preview_role: null,
                  expires_at: futureExpiry,
                  display_name: "Admin",
                  avatar_url: null,
                } as T;
              }
              if (query.includes("admin_allowlist")) {
                return { is_admin: 1 } as T;
              }
              return null;
            },
            async all<T>(): Promise<{ results: T[] }> {
              return { results: [] };
            },
            async run(): Promise<{ success: boolean }> {
              return { success: true };
            },
          };
        },
      };
    },
  };
  return mockDb as unknown as D1Database;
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
      const res = await worker.fetch(new Request(`https://prismoar.example.com${item.path}`, {
        method: item.method,
      }));
      expect(res.status, `${item.method} ${item.path}`).toBe(401);
      const body = (await res.json()) as { success: boolean; responseCode: string };
      expect(body.success).toBe(false);
      expect(body.responseCode).toBe("UNAUTHENTICATED");
    }
  });

  it("rejects reserved authHeaderName values on POST /api/admin/observability/destinations", async () => {
    const rawSession = "session_token_admin_test";
    const rawCsrf = "csrf_token_admin_test";
    const [sessionHash, csrfHash] = await Promise.all([
      sha256Hex(rawSession),
      sha256Hex(rawCsrf),
    ]);
    const db = createAdminSessionDb(sessionHash, csrfHash);

    const reservedHeaders = [
      "User-Agent",
      "user-agent",
      "USER-AGENT",
      "Content-Type",
      "content-type",
      "Host",
      " host ",
    ];

    for (const authHeaderName of reservedHeaders) {
      const req = new Request(
        "https://prismoar.example.com/api/admin/observability/destinations",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://prismoar.example.com",
            Cookie: `__Host-session=${rawSession}; __Host-csrf=${rawCsrf}`,
            "X-CSRF-Token": rawCsrf,
          },
          body: JSON.stringify({
            name: "OTLP Test",
            endpointUrl: "https://otlp.example.com/v1/traces",
            authHeaderName,
          }),
        },
      );

      const res = await worker.fetch(req, {
        DB: db,
        APP_ORIGIN: "https://prismoar.example.com",
        ENVIRONMENT: "production",
      });

      expect(res.status, `authHeaderName=${authHeaderName}`).toBe(400);
      const body = (await res.json()) as ApiEnvelope<null>;
      expect(body.success).toBe(false);
      expect(body.responseCode).toBe("INVALID_DESTINATION");
    }
  });
});
