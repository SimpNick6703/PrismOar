import { describe, expect, it } from "vitest";
import { queryAuditLogs, writeAuditLog } from "../../src/worker/audit.js";
import { createSqliteD1 } from "./helpers/sqlite-d1.js";

describe("audit log storage and scoping", () => {
  it("redacts sensitive diff fields and enforces strict admin vs user scope isolation", async () => {
    const db = createSqliteD1();
    try {
      await writeAuditLog(db, {
        scope: "admin",
        actorUserId: "usr_admin",
        actorRole: "admin",
        actorDisplay: "Admin One",
        action: "secret.update",
        resourceType: "encrypted_secret",
        resourceId: "otlp.dest_1.authorization",
        summary: "Updated OTLP auth header.",
        diff: {
          authorization: "Bearer super-secret-token",
          apiKey: "sk-live-secret-1234",
          authChanged: true,
        },
        requestId: "req-aud-1",
        nowMs: 1_000,
      });

      await writeAuditLog(db, {
        scope: "user",
        actorUserId: "usr_alice",
        actorRole: "user",
        actorDisplay: "Alice",
        action: "thread.delete",
        resourceType: "thread",
        resourceId: "thr_1",
        summary: "Deleted learning thread.",
        requestId: "req-aud-2",
        nowMs: 2_000,
      });

      await writeAuditLog(db, {
        scope: "user",
        actorUserId: "usr_bob",
        actorRole: "user",
        actorDisplay: "Bob",
        action: "preferences.update",
        resourceType: "user_preferences",
        resourceId: "usr_bob",
        summary: "Updated preferences.",
        requestId: "req-aud-3",
        nowMs: 3_000,
      });

      const adminLogs = await queryAuditLogs(db, { scope: "admin", limit: 10 });
      expect(adminLogs).toHaveLength(1);
      expect(adminLogs[0]?.action).toBe("secret.update");
      expect(adminLogs[0]?.diff?.["authorization"]).toBe("[REDACTED]");
      expect(adminLogs[0]?.diff?.["apiKey"]).toBe("[REDACTED]");
      expect(adminLogs[0]?.diff?.["authChanged"]).toBe(true);

      const aliceLogs = await queryAuditLogs(db, {
        scope: "user",
        actorUserId: "usr_alice",
        limit: 10,
      });
      expect(aliceLogs).toHaveLength(1);
      expect(aliceLogs[0]?.actorUserId).toBe("usr_alice");
      expect(aliceLogs[0]?.action).toBe("thread.delete");

      const bobLogs = await queryAuditLogs(db, {
        scope: "user",
        actorUserId: "usr_bob",
        limit: 10,
      });
      expect(bobLogs).toHaveLength(1);
      expect(bobLogs[0]?.actorUserId).toBe("usr_bob");
    } finally {
      db.close();
    }
  });
});
