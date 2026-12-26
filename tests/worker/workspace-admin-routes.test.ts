import { describe, expect, it } from "vitest";
import { parseApiEnvelope, parseArray, parseFiniteNumber, parseRecord, parseString, isNullableString } from "../../src/shared/runtime-guards.js";
import worker from "../../src/worker/index.js";

function createAdminMockDb(): D1Database {
  const prepare = (sql: string): D1PreparedStatement => {
    const normalized = sql.replace(/\s+/g, " ").trim();
    const stmt = {
      bind: () => stmt,
      first: async () => {
        if (normalized.includes("FROM sessions s")) {
          return {
            token_hash: "hashed",
            user_id: "usr_admin",
            csrf_hash: "csrf_hashed",
            preview_role: null,
            expires_at: Date.now() + 60_000,
            display_name: "Admin User",
            avatar_url: null,
          };
        }
        if (normalized.includes("SELECT 1 AS is_admin")) {
          return { is_admin: 1 };
        }
        if (normalized.includes("FROM prompts WHERE slug")) {
          return {
            slug: "system-tutor",
            title: "System Tutor",
            description: "Default tutor prompt",
            active_version_id: "pv_1",
            allowed_vars_json: "[]",
            updated_by: "usr_admin",
            updated_at: 1_700_000_000_000,
          };
        }
        return null;
      },
      all: async () => {
        if (normalized.includes("FROM prompt_versions")) {
          return {
            results: [
              {
                id: "pv_1",
                version_number: 1,
                content_md: "# Tutor",
                content_sha256: "abc123",
                change_summary: "Initial",
                status: "published",
                created_by: "usr_admin",
                created_at: 1_700_000_000_000,
              },
            ],
            success: true,
            meta: {},
          };
        }
        if (normalized.includes("FROM app_settings")) {
          return {
            results: [
              {
                key: "daily_limit_inr",
                value_json: "25",
                description: "Daily hosted credit limit",
                updated_by: "usr_admin",
                updated_at: 1_700_000_000_000,
              },
            ],
            success: true,
            meta: {},
          };
        }
        if (normalized.includes("FROM admin_allowlist")) {
          return {
            results: [
              {
                provider: "discord",
                provider_user_id: "12345",
                note: "bootstrap",
                added_by: "env",
                created_at: 1_700_000_000_000,
              },
            ],
            success: true,
            meta: {},
          };
        }
        return { results: [], success: true, meta: {} };
      },
      run: async () => ({ results: [], success: true, meta: {} }),
      raw: async () => [],
    };
    return stmt as unknown as D1PreparedStatement;
  };
  return {
    prepare,
    batch: async () => [],
    exec: async () => ({ count: 0, duration: 0 }),
    withSession: () => {
      throw new Error("not implemented");
    },
    dump: async () => new ArrayBuffer(0),
  } as unknown as D1Database;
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
      const body = parseApiEnvelope(await res.json(), parseRecord);
      expect(body).not.toBeNull();
      expect(body?.success).toBe(false);
      expect(body?.responseCode).toBe("UNAUTHENTICATED");
    }
  });

  it("returns typed D1 rows for admin prompt versions, settings, and admin allowlist", async () => {
    const env = {
      DB: createAdminMockDb(),
      APP_ORIGIN: "https://prismoar.example.com",
    };
    const headers = {
      Cookie: "__Host-session=123456789012345678901234567890",
    };

    const promptRes = await worker.fetch(
      new Request("https://prismoar.example.com/api/admin/prompts/system-tutor", { headers }),
      env,
    );
    expect(promptRes.status).toBe(200);
    const promptEnv = parseApiEnvelope(await promptRes.json(), (val) => {
      const rec = parseRecord(val);
      if (rec === null) return null;
      const prompt = parseRecord(rec["prompt"]);
      const versions = parseArray((item) => {
        const vRec = parseRecord(item);
        if (vRec === null) return null;
        const id = parseString(vRec["id"]);
        const versionNumber = parseFiniteNumber(vRec["version_number"]);
        const contentMd = parseString(vRec["content_md"]);
        if (id === null || versionNumber === null || contentMd === null) return null;
        return { id, version_number: versionNumber, content_md: contentMd };
      })(rec["versions"]);
      if (prompt === null || versions === null) return null;
      return { prompt, versions };
    });
    expect(promptEnv?.success).toBe(true);
    expect(promptEnv?.data?.versions).toHaveLength(1);
    expect(promptEnv?.data?.versions[0]?.id).toBe("pv_1");

    const settingsRes = await worker.fetch(
      new Request("https://prismoar.example.com/api/admin/settings", { headers }),
      env,
    );
    expect(settingsRes.status).toBe(200);
    const settingsEnv = parseApiEnvelope(
      await settingsRes.json(),
      parseArray((item) => {
        const rec = parseRecord(item);
        if (rec === null) return null;
        const key = parseString(rec["key"]);
        const valueJson = parseString(rec["value_json"]);
        const description = rec["description"];
        if (key === null || valueJson === null || !isNullableString(description)) return null;
        return { key, value_json: valueJson, description };
      }),
    );
    expect(settingsEnv?.success).toBe(true);
    expect(settingsEnv?.data?.[0]?.key).toBe("daily_limit_inr");

    const adminsRes = await worker.fetch(
      new Request("https://prismoar.example.com/api/admin/admins", { headers }),
      env,
    );
    expect(adminsRes.status).toBe(200);
    const adminsEnv = parseApiEnvelope(
      await adminsRes.json(),
      parseArray((item) => {
        const rec = parseRecord(item);
        if (rec === null) return null;
        const provider = parseString(rec["provider"]);
        const providerUserId = parseString(rec["provider_user_id"]);
        const note = rec["note"];
        if (provider === null || providerUserId === null || !isNullableString(note)) return null;
        return { provider, provider_user_id: providerUserId, note };
      }),
    );
    expect(adminsEnv?.success).toBe(true);
    expect(adminsEnv?.data?.[0]?.provider).toBe("discord");
    expect(adminsEnv?.data?.[0]?.provider_user_id).toBe("12345");
  });
});
