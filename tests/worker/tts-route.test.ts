import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../../src/worker/crypto.js";
import type { AppEnv } from "../../src/worker/env.js";
import worker from "../../src/worker/index.js";
import { createSqliteD1Harness } from "./helpers/sqlite-d1.js";

const BASE_URL = "https://prismoar.example.com";

async function seedAuthedEnv(overrides: Partial<AppEnv> = {}) {
  const harness = createSqliteD1Harness();
  const now = Date.now();
  const rawSession = "tts_test_session_token";
  const rawCsrf = "tts_test_csrf_token";
  const sessionHash = await sha256Hex(rawSession);
  const csrfHash = await sha256Hex(rawCsrf);

  harness.sqlite
    .prepare(`INSERT INTO users (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)`)
    .run("usr_tts_1", "TTS User", now, now);
  harness.sqlite
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, csrf_hash, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(sessionHash, "usr_tts_1", csrfHash, now + 86_400_000, now);

  const env: AppEnv = {
    DB: harness.db,
    APP_ORIGIN: BASE_URL,
    HOSTED_AI_BASE_URL: "https://api.sarvam.ai/v2",
    SARVAM_API_KEY: "hosted-tts-key",
    ...overrides,
  };

  return {
    harness,
    env,
    headers: {
      "Content-Type": "application/json",
      Origin: BASE_URL,
      Cookie: `__Host-session=${rawSession}; __Host-csrf=${rawCsrf}`,
      "X-CSRF-Token": rawCsrf,
    },
  };
}

describe("POST /api/tts", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rejects unauthenticated requests with 401 and missing CSRF with 403", async () => {
    const { harness, env } = await seedAuthedEnv();
    try {
      const unauthed = await worker.fetch(
        new Request(`${BASE_URL}/api/tts`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "Hello" }),
        }),
        env,
      );
      expect(unauthed.status).toBe(401);

      const sessionHash = await sha256Hex("tts_test_session_token");
      expect(sessionHash.length).toBeGreaterThan(0);
      const noCsrf = await worker.fetch(
        new Request(`${BASE_URL}/api/tts`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: BASE_URL,
            Cookie: "__Host-session=tts_test_session_token; __Host-csrf=tts_test_csrf_token",
          },
          body: JSON.stringify({ text: "Hello" }),
        }),
        env,
      );
      expect(noCsrf.status).toBe(403);
    } finally {
      harness.close();
    }
  });

  it("validates text bounds and returns 503 when no Sarvam key is configured", async () => {
    const { harness, env, headers } = await seedAuthedEnv({ SARVAM_API_KEY: "" });
    try {
      const emptyText = await worker.fetch(
        new Request(`${BASE_URL}/api/tts`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "   " }),
        }),
        env,
      );
      expect(emptyText.status).toBe(400);

      const tooLong = await worker.fetch(
        new Request(`${BASE_URL}/api/tts`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "a".repeat(2001) }),
        }),
        env,
      );
      expect(tooLong.status).toBe(400);

      const unconfigured = await worker.fetch(
        new Request(`${BASE_URL}/api/tts`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Hello world" }),
        }),
        env,
      );
      expect(unconfigured.status).toBe(503);
    } finally {
      harness.close();
    }
  });

  it("streams validated audio from Sarvam root endpoint with api-subscription-key and BYOK override", async () => {
    const { harness, env, headers } = await seedAuthedEnv();
    let seenUrl = "";
    let seenApiKeyHeader = "";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      seenUrl = String(input);
      seenApiKeyHeader = new Headers(init?.headers).get("api-subscription-key") ?? "";
      const mp3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0x03]);
      return new Response(
        JSON.stringify({ audios: [Buffer.from(mp3Bytes).toString("base64")] }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    });

    try {
      const res = await worker.fetch(
        new Request(`${BASE_URL}/api/tts`, {
          method: "POST",
          headers: { ...headers, "X-Sarvam-Key": "byok-session-tts-key" },
          body: JSON.stringify({ text: "Walk through step one.", language: "en-IN" }),
        }),
        env,
      );
      expect(res.status).toBe(200);
      expect(seenUrl).toBe("https://api.sarvam.ai/text-to-speech");
      expect(seenApiKeyHeader).toBe("byok-session-tts-key");
      expect(res.headers.get("Content-Type")).toBe("audio/mpeg");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Content-Security-Policy")).toContain("media-src 'self' blob:");
      const body = new Uint8Array(await res.arrayBuffer());
      expect(Array.from(body)).toEqual([0x49, 0x44, 0x33, 0x03]);
    } finally {
      harness.close();
    }
  });

  it("returns sanitized 502 error envelope when upstream TTS fails", async () => {
    const { harness, env, headers } = await seedAuthedEnv();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("upstream secret hosted-tts-key boom", { status: 500 }),
    );
    try {
      const res = await worker.fetch(
        new Request(`${BASE_URL}/api/tts`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Speak this" }),
        }),
        env,
      );
      expect(res.status).toBe(502);
      const raw = await res.text();
      expect(raw).not.toContain("hosted-tts-key");
      expect(raw).toContain("TTS_UPSTREAM_FAILED");
    } finally {
      harness.close();
    }
  });
});
