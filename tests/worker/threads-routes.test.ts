import { describe, expect, it } from "vitest";
import type { ApiEnvelope } from "../../src/shared/api-envelope.js";
import { sha256Hex } from "../../src/worker/crypto.js";
import type { AppEnv } from "../../src/worker/env.js";
import type { AppContext } from "../../src/worker/http-utils.js";
import worker from "../../src/worker/index.js";
import {
  normalizeSessionApiKey,
  resolveAiCredentials,
} from "../../src/worker/routes/workspace/ai-credentials.js";
import {
  parseJoinedThreadRow,
  parseMessageRow,
} from "../../src/worker/routes/workspace/threads-detail.js";
import { runTurnPreflight } from "../../src/worker/routes/workspace/turn-preflight.js";
import { createSqliteD1Harness, type SqliteD1Harness } from "./helpers/sqlite-d1.js";

const ORIGIN = "https://prismoar.example.com";
const SESSION_TOKEN = "sess_threads_routes_test_001";
const CSRF_TOKEN = "csrf_threads_routes_test_001";

async function seedUser(harness: SqliteD1Harness): Promise<void> {
  const now = Date.now();
  const [tokenHash, csrfHash] = await Promise.all([
    sha256Hex(SESSION_TOKEN),
    sha256Hex(CSRF_TOKEN),
  ]);
  harness.sqlite
    .prepare(`INSERT INTO users (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)`)
    .run("usr_thr_1", "Thread Tester", now, now);
  harness.sqlite
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, csrf_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`,
    )
    .run(tokenHash, "usr_thr_1", csrfHash, now + 86_400_000, now);
}

function authedPostHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    Cookie: `__Host-session=${SESSION_TOKEN}; __Host-csrf=${CSRF_TOKEN}`,
    Origin: ORIGIN,
    "X-CSRF-Token": CSRF_TOKEN,
    "Content-Type": "application/json",
    ...extra,
  };
}

describe("Workspace thread routes and preflight boundary hardening", () => {
  it("POST /api/threads accepts empty/whitespace bodies, rejects malformed/non-object JSON with 400 INVALID_JSON, and rejects starterId > 128", async () => {
    const harness = createSqliteD1Harness();
    try {
      await seedUser(harness);
      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        ENVIRONMENT: "production",
      };

      // 1. Empty body creates default guided_chat thread.
      const emptyRes = await worker.fetch(
        new Request(`${ORIGIN}/api/threads`, {
          method: "POST",
          headers: authedPostHeaders(),
          body: "",
        }),
        env,
      );
      expect(emptyRes.status).toBe(201);
      const emptyBody = (await emptyRes.json()) as ApiEnvelope<{ mode: string; starterId: string | null }>;
      expect(emptyBody.data?.mode).toBe("guided_chat");
      expect(emptyBody.data?.starterId).toBeNull();

      // 2. Whitespace-only body creates default guided_chat thread.
      const wsRes = await worker.fetch(
        new Request(`${ORIGIN}/api/threads`, {
          method: "POST",
          headers: authedPostHeaders(),
          body: "   \n\t  ",
        }),
        env,
      );
      expect(wsRes.status).toBe(201);

      // 3. Malformed JSON, array, primitive, and null all return 400 INVALID_JSON without inserting rows.
      for (const badBody of ["{bad-json", "[1,2,3]", '"hello"', "42", "null"]) {
        const badRes = await worker.fetch(
          new Request(`${ORIGIN}/api/threads`, {
            method: "POST",
            headers: authedPostHeaders(),
            body: badBody,
          }),
          env,
        );
        expect(badRes.status, badBody).toBe(400);
        const parsed = (await badRes.json()) as ApiEnvelope<null>;
        expect(parsed.responseCode, badBody).toBe("INVALID_JSON");
      }

      // 4. starterId > 128 characters returns 400 INVALID_STARTER_ID.
      const longStarterRes = await worker.fetch(
        new Request(`${ORIGIN}/api/threads`, {
          method: "POST",
          headers: authedPostHeaders(),
          body: JSON.stringify({ mode: "guided_chat", starterId: "s".repeat(129) }),
        }),
        env,
      );
      expect(longStarterRes.status).toBe(400);
      const longStarterBody = (await longStarterRes.json()) as ApiEnvelope<null>;
      expect(longStarterBody.responseCode).toBe("INVALID_STARTER_ID");

      // Only the 2 valid empty/whitespace threads were inserted.
      const countRow = harness.sqlite
        .prepare(`SELECT COUNT(*) AS cnt FROM threads WHERE user_id = ?`)
        .get("usr_thr_1") as { cnt: number };
      expect(countRow.cnt).toBe(2);
    } finally {
      harness.close();
    }
  });

  it("POST /api/threads rejects Idempotency-Key longer than 128 characters with 400 INVALID_IDEMPOTENCY_KEY and zero idempotency_keys writes", async () => {
    const harness = createSqliteD1Harness();
    try {
      await seedUser(harness);
      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        ENVIRONMENT: "production",
      };

      const res = await worker.fetch(
        new Request(`${ORIGIN}/api/threads`, {
          method: "POST",
          headers: authedPostHeaders({
            "Idempotency-Key": "k".repeat(129),
          }),
          body: JSON.stringify({ mode: "guided_chat" }),
        }),
        env,
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as ApiEnvelope<null>;
      expect(body.responseCode).toBe("INVALID_IDEMPOTENCY_KEY");
      expect(body.requestId).toBe(res.headers.get("X-Request-Id"));

      const idemCount = harness.sqlite
        .prepare(`SELECT COUNT(*) AS cnt FROM idempotency_keys`)
        .get() as { cnt: number };
      expect(idemCount.cnt).toBe(0);
    } finally {
      harness.close();
    }
  });

  it("GET /api/threads defaults empty or whitespace ?limit= to 30 instead of clamping to 1", async () => {
    const harness = createSqliteD1Harness();
    try {
      await seedUser(harness);
      const now = Date.now();
      for (let i = 1; i <= 5; i += 1) {
        harness.sqlite
          .prepare(
            `INSERT INTO threads (id, user_id, title, title_source, mode, starter_id, last_activity_at, expires_at, created_at)
             VALUES (?, ?, ?, 'manual', 'guided_chat', NULL, ?, ?, ?)`,
          )
          .run(`thr_lim_${i}`, "usr_thr_1", `Thread ${i}`, now - i * 1000, now + 86_400_000, now - i * 1000);
      }

      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        ENVIRONMENT: "production",
      };

      for (const qs of ["?limit=", "?limit=%20%20"]) {
        const res = await worker.fetch(
          new Request(`${ORIGIN}/api/threads${qs}`, {
            method: "GET",
            headers: { Cookie: `__Host-session=${SESSION_TOKEN}` },
          }),
          env,
        );
        expect(res.status, qs).toBe(200);
        const body = (await res.json()) as ApiEnvelope<Array<{ id: string }>>;
        expect(body.data?.length, qs).toBe(5);
      }
    } finally {
      harness.close();
    }
  });

  it("POST /api/threads/:id/turn treats whitespace-only X-Sarvam-Key as absent and enforces hosted model allowlist", async () => {
    const harness = createSqliteD1Harness();
    try {
      await seedUser(harness);
      const now = Date.now();
      harness.sqlite
        .prepare(
          `INSERT INTO threads (id, user_id, title, title_source, mode, starter_id, last_activity_at, expires_at, created_at)
           VALUES (?, ?, 'Preflight Test', 'manual', 'guided_chat', NULL, ?, ?, ?)`,
        )
        .run("thr_preflight_1", "usr_thr_1", now, now + 86_400_000, now);
      harness.sqlite
        .prepare(
          `INSERT INTO app_settings (key, value_json, updated_at)
           VALUES ('ai.hosted_allowed_models', ?, ?)`,
        )
        .run(JSON.stringify(["sarvam-105b"]), now);

      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        ENVIRONMENT: "production",
        SARVAM_API_KEY: "sk_hosted_secret_9876",
      };

      const res = await worker.fetch(
        new Request(`${ORIGIN}/api/threads/thr_preflight_1/turn`, {
          method: "POST",
          headers: authedPostHeaders({
            "X-Sarvam-Key": "   \t  ",
          }),
          body: JSON.stringify({ message: "Hello", model: "disallowed-model" }),
        }),
        env,
      );
      expect(res.status).toBe(403);
      const body = (await res.json()) as ApiEnvelope<null>;
      expect(body.responseCode).toBe("MODEL_NOT_ALLOWED");
    } finally {
      harness.close();
    }
  });

  it("normalizeSessionApiKey, resolveAiCredentials, and runTurnPreflight treat whitespace-only X-Sarvam-Key as absent", async () => {
    expect(normalizeSessionApiKey(null)).toBeNull();
    expect(normalizeSessionApiKey(undefined)).toBeNull();
    expect(normalizeSessionApiKey("   \t\r\n  ")).toBeNull();
    expect(normalizeSessionApiKey("  sk_live_key  ")).toBe("sk_live_key");

    const harness = createSqliteD1Harness();
    try {
      await seedUser(harness);
      const now = Date.now();
      harness.sqlite
        .prepare(
          `INSERT INTO threads (id, user_id, title, title_source, mode, starter_id, last_activity_at, expires_at, created_at)
           VALUES (?, ?, 'Direct Preflight', 'manual', 'guided_chat', NULL, ?, ?, ?)`,
        )
        .run("thr_direct_1", "usr_thr_1", now, now + 86_400_000, now);
      harness.sqlite
        .prepare(
          `INSERT INTO app_settings (key, value_json, updated_at)
           VALUES ('ai.hosted_allowed_models', ?, ?)`,
        )
        .run(JSON.stringify(["sarvam-105b"]), now);

      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        ENVIRONMENT: "production",
        SARVAM_API_KEY: "sk_hosted_secret_9876",
      };

      const creds = await resolveAiCredentials(harness.db, env, "usr_thr_1", "   \t  ", now);
      expect(creds?.source).toBe("hosted");
      expect(creds?.apiKey).toBe("sk_hosted_secret_9876");

      const mockContext = {
        env,
        req: {
          header(name: string): string | undefined {
            return name.toLowerCase() === "x-sarvam-key" ? "   \t  " : undefined;
          },
        },
      } as unknown as AppContext;

      const preflight = await runTurnPreflight({
        c: mockContext,
        db: harness.db,
        requestId: "req-ws-key",
        userId: "usr_thr_1",
        threadId: "thr_direct_1",
        body: { message: "Hello", model: "disallowed-model" },
        now,
      });
      expect(preflight.ok).toBe(false);
      if (!preflight.ok) {
        expect(preflight.envelope.statusCode).toBe(403);
        expect(preflight.envelope.responseCode).toBe("MODEL_NOT_ALLOWED");
      }
    } finally {
      harness.close();
    }
  });

  it("parseJoinedThreadRow and parseMessageRow drop malformed D1 rows", () => {
    expect(parseJoinedThreadRow(null)).toBeNull();
    expect(parseJoinedThreadRow({ id: 123 })).toBeNull();
    expect(parseMessageRow({ id: "m1", role: "user", content_text: "hi", token_estimate: "bad" })).toBeNull();

    const validMsg = parseMessageRow({
      id: "m1",
      role: "user",
      content_text: "hi",
      token_estimate: 4,
      compaction_id: null,
      created_at: 1000,
    });
    expect(validMsg?.id).toBe("m1");
  });
});
