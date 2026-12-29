import { describe, expect, it } from "vitest";
import {
  getAppSettings,
  isProtectedSecretKey,
  maskSecretHint,
} from "../../src/worker/settings-store.js";
import { createSqliteD1Harness } from "./helpers/sqlite-d1.js";

describe("settings-store helpers", () => {
  it("masks secrets to last 4 characters only", () => {
    expect(maskSecretHint("sk-1234567890abcd")).toBe("abcd");
    expect(maskSecretHint("abc")).toBe("");
    expect(maskSecretHint("")).toBe("");
  });

  it("protects lockout-critical keys from UI deletion", () => {
    expect(isProtectedSecretKey("CREDENTIAL_ENCRYPTION_KEY")).toBe(true);
    expect(isProtectedSecretKey("API_AUTH_SECRET")).toBe(true);
    expect(isProtectedSecretKey("OAUTH_DISCORD_CLIENT_SECRET")).toBe(true);
    expect(isProtectedSecretKey("otlp.dest_1.authorization")).toBe(false);
    expect(isProtectedSecretKey("SARVAM_API_KEY")).toBe(false);
  });

  it("getAppSettings returns an empty map without querying D1 when keys is empty", async () => {
    let prepareCount = 0;
    const mockDb = {
      prepare() {
        prepareCount += 1;
        throw new Error("Should not query D1 when keys is empty");
      },
    } as unknown as D1Database;

    const result = await getAppSettings(mockDb, []);
    expect(result.size).toBe(0);
    expect(prepareCount).toBe(0);
  });

  it("getAppSettings fetches multiple keys in one bounded query, deduplicates keys, and ignores malformed JSON", async () => {
    const harness = createSqliteD1Harness();
    try {
      const now = Date.now();
      harness.sqlite
        .prepare(
          `INSERT INTO app_settings (key, value_json, updated_by, updated_at)
           VALUES (?, ?, 'admin_1', ?), (?, ?, 'admin_1', ?), (?, ?, 'admin_1', ?)`,
        )
        .run(
          "postgres_sync.mode",
          JSON.stringify("http"),
          now,
          "postgres_sync.flush_after_days",
          JSON.stringify(45),
          now,
          "postgres_sync.broken",
          "{not-valid-json",
          now,
        );

      let prepareCount = 0;
      let lastSql = "";
      const countingDb: D1Database = {
        prepare(sql: string) {
          prepareCount += 1;
          lastSql = sql;
          return harness.db.prepare(sql);
        },
        batch: harness.db.batch.bind(harness.db),
        exec: harness.db.exec.bind(harness.db),
        withSession: harness.db.withSession.bind(harness.db),
        dump: harness.db.dump.bind(harness.db),
      };

      const settings = await getAppSettings(countingDb, [
        "postgres_sync.mode",
        "postgres_sync.flush_after_days",
        "postgres_sync.mode",
        "postgres_sync.broken",
        "postgres_sync.missing",
      ]);

      expect(prepareCount).toBe(1);
      expect(lastSql).toContain("WHERE key IN (?1, ?2, ?3, ?4)");
      expect(lastSql).toContain("LIMIT ?5");
      expect(settings.get("postgres_sync.mode")).toBe("http");
      expect(settings.get("postgres_sync.flush_after_days")).toBe(45);
      expect(settings.get("postgres_sync.broken")).toBeUndefined();
      expect(settings.get("postgres_sync.missing")).toBeUndefined();
    } finally {
      harness.close();
    }
  });
});
