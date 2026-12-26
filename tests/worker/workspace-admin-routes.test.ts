import { describe, expect, it } from "vitest";
import worker from "../../src/worker/index.js";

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
});
