import { afterEach, describe, expect, it, vi } from "vitest";
import { DOC_INTEL_LIMITS } from "../../src/shared/doc-intel.js";
import { encryptWithAad, sha256Hex } from "../../src/worker/crypto.js";
import type { AppEnv } from "../../src/worker/env.js";
import * as httpUtils from "../../src/worker/http-utils.js";
import worker from "../../src/worker/index.js";
import { expireTransientRecords } from "../../src/worker/maintenance.js";
import { createSqliteD1Harness, type SqliteD1Harness } from "./helpers/sqlite-d1.js";

const ORIGIN = "https://prismoar.example.com";
const SESSION_TOKEN = "sess_doc_intel_test_token_001";
const CSRF_TOKEN = "csrf_doc_intel_test_token_001";
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]);
const SVG_BYTES = new TextEncoder().encode("<svg><script>alert(1)</script></svg>");

async function callWorker(
  path: string,
  init: RequestInit,
  env: AppEnv,
): Promise<Response> {
  return worker.fetch(new Request(`${ORIGIN}${path}`, init), env);
}

function seedCreditPolicy(
  harness: SqliteD1Harness,
  dailyLimitInr: number,
  expiresAtIso: string,
): void {
  const now = Date.now();
  harness.sqlite
    .prepare(
      `INSERT INTO app_settings (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    )
    .run("credits.daily_limit_inr", JSON.stringify(dailyLimitInr), now);
  harness.sqlite
    .prepare(
      `INSERT INTO app_settings (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    )
    .run("credits.expires_at", JSON.stringify(expiresAtIso), now);
}

async function seedUserSession(
  harness: SqliteD1Harness,
  options: {
    readonly userId?: string;
    readonly displayName?: string;
    readonly sessionToken?: string;
    readonly csrfToken?: string;
    readonly seedActiveCredits?: boolean;
  } = {},
): Promise<void> {
  const now = Date.now();
  const userId = options.userId ?? "usr_doc";
  const displayName = options.displayName ?? "Learner";
  const sessionToken = options.sessionToken ?? SESSION_TOKEN;
  const csrfToken = options.csrfToken ?? CSRF_TOKEN;
  const [tokenHash, csrfHash] = await Promise.all([
    sha256Hex(sessionToken),
    sha256Hex(csrfToken),
  ]);
  harness.sqlite
    .prepare(`INSERT INTO users (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)`)
    .run(userId, displayName, now, now);
  harness.sqlite
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, csrf_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`,
    )
    .run(tokenHash, userId, csrfHash, now + 86_400_000, now);
  if (options.seedActiveCredits !== false) {
    seedCreditPolicy(harness, 100, new Date(now + 86_400_000).toISOString());
  }
}

describe("Document AI Worker routes", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("enforces authentication, CSRF, 21 MiB multipart Content-Length ceiling, magic bytes, and valid BCP-47 language", async () => {
    const harness = createSqliteD1Harness();
    try {
      await seedUserSession(harness);
      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        SARVAM_API_KEY: "sk_hosted_secret_9876",
      };

      const unauth = await callWorker("/api/doc-intel/jobs", { method: "POST" }, env);
      expect(unauth.status).toBe(401);

      const noCsrf = await callWorker(
        "/api/doc-intel/jobs",
        {
          method: "POST",
          headers: {
            Cookie: `__Host-session=${SESSION_TOKEN}`,
            Origin: ORIGIN,
          },
        },
        env,
      );
      expect(noCsrf.status).toBe(403);

      const oversized = await callWorker(
        "/api/doc-intel/jobs",
        {
          method: "POST",
          headers: {
            Cookie: `__Host-session=${SESSION_TOKEN}; __Host-csrf=${CSRF_TOKEN}`,
            Origin: ORIGIN,
            "X-CSRF-Token": CSRF_TOKEN,
            "Content-Length": String(DOC_INTEL_LIMITS.maxMultipartPayloadBytes + 1),
          },
        },
        env,
      );
      expect(oversized.status).toBe(413);
      const oversizedBody = (await oversized.json()) as { responseCode: string };
      expect(oversizedBody.responseCode).toBe("PAYLOAD_TOO_LARGE");

      const spoofedForm = new FormData();
      spoofedForm.append("file", new File([SVG_BYTES], "fake.pdf", { type: "application/pdf" }));
      const spoofedRes = await callWorker(
        "/api/doc-intel/jobs",
        {
          method: "POST",
          headers: {
            Cookie: `__Host-session=${SESSION_TOKEN}; __Host-csrf=${CSRF_TOKEN}`,
            Origin: ORIGIN,
            "X-CSRF-Token": CSRF_TOKEN,
          },
          body: spoofedForm,
        },
        env,
      );
      expect(spoofedRes.status).toBe(415);

      const badLangForm = new FormData();
      badLangForm.append("file", new File([PDF_BYTES], "notes.pdf", { type: "application/pdf" }));
      badLangForm.append("language", "invalid-lang");
      const badLangRes = await callWorker(
        "/api/doc-intel/jobs",
        {
          method: "POST",
          headers: {
            Cookie: `__Host-session=${SESSION_TOKEN}; __Host-csrf=${CSRF_TOKEN}`,
            Origin: ORIGIN,
            "X-CSRF-Token": CSRF_TOKEN,
          },
          body: badLangForm,
        },
        env,
      );
      expect(badLangRes.status).toBe(400);

      const badJobId = await callWorker(
        "/api/doc-intel/jobs/..bad",
        {
          method: "GET",
          headers: { Cookie: `__Host-session=${SESSION_TOKEN}` },
        },
        env,
      );
      expect(badJobId.status).toBe(400);
    } finally {
      harness.close();
    }
  });

  it("submits Sarvam job (202), polls extracted Markdown (200), requires Azure headers, and sanitizes upstream errors", async () => {
    const harness = createSqliteD1Harness();
    try {
      await seedUserSession(harness);
      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        SARVAM_API_KEY: "sk_hosted_secret_9876",
      };

      globalThis.fetch = vi.fn<typeof fetch>(async (url) => {
        const target = String(url);
        if (target.endsWith("/parse")) {
          return new Response(JSON.stringify({ job_id: "sarvam_job_0001", status: "pending" }), {
            status: 202,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (target.endsWith("/status")) {
          return new Response(
            JSON.stringify({
              job_id: "sarvam_job_0001",
              status: "completed",
              usage: { pages_total: 1 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            documents: [
              { pages: [{ page_number: 1, blocks: [{ reading_order: 1, layout_tag: "heading", text: "வணக்கம்" }] }] },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      });

      const form = new FormData();
      form.append("file", new File([PDF_BYTES], "tamil-notes.pdf", { type: "application/pdf" }));
      form.append("language", "ta-IN");
      const submitRes = await callWorker(
        "/api/doc-intel/jobs",
        {
          method: "POST",
          headers: {
            Cookie: `__Host-session=${SESSION_TOKEN}; __Host-csrf=${CSRF_TOKEN}`,
            Origin: ORIGIN,
            "X-CSRF-Token": CSRF_TOKEN,
          },
          body: form,
        },
        env,
      );
      expect(submitRes.status).toBe(202);
      expect(submitRes.headers.get("Cache-Control")).toBe("no-store");
      const submitBody = (await submitRes.json()) as {
        data: { provider: string; jobId: string; language: string };
      };
      expect(submitBody.data.provider).toBe("sarvam");
      expect(submitBody.data.jobId).toBe("sarvam_job_0001");
      expect(submitBody.data.language).toBe("ta-IN");

      const pollRes = await callWorker(
        "/api/doc-intel/jobs/sarvam_job_0001?provider=sarvam",
        {
          method: "GET",
          headers: { Cookie: `__Host-session=${SESSION_TOKEN}` },
        },
        env,
      );
      expect(pollRes.status).toBe(200);
      const pollBody = (await pollRes.json()) as {
        data: { status: string; extractedMarkdown: string };
      };
      expect(pollBody.data.status).toBe("succeeded");
      expect(pollBody.data.extractedMarkdown).toBe("## வணக்கம்");

      const azureForm = new FormData();
      azureForm.append("file", new File([PDF_BYTES], "doc.pdf", { type: "application/pdf" }));
      azureForm.append("provider", "azure");
      const missingAzure = await callWorker(
        "/api/doc-intel/jobs",
        {
          method: "POST",
          headers: {
            Cookie: `__Host-session=${SESSION_TOKEN}; __Host-csrf=${CSRF_TOKEN}`,
            Origin: ORIGIN,
            "X-CSRF-Token": CSRF_TOKEN,
          },
          body: azureForm,
        },
        env,
      );
      expect(missingAzure.status).toBe(400);

      globalThis.fetch = vi.fn<typeof fetch>(async () => {
        return new Response("upstream failure sk_hosted_secret_9876", { status: 500 });
      });
      const failForm = new FormData();
      failForm.append("file", new File([PDF_BYTES], "doc.pdf", { type: "application/pdf" }));
      const failRes = await callWorker(
        "/api/doc-intel/jobs",
        {
          method: "POST",
          headers: {
            Cookie: `__Host-session=${SESSION_TOKEN}; __Host-csrf=${CSRF_TOKEN}`,
            Origin: ORIGIN,
            "X-CSRF-Token": CSRF_TOKEN,
          },
          body: failForm,
        },
        env,
      );
      expect(failRes.status).toBe(502);
      const failText = await failRes.text();
      expect(failText).not.toContain("sk_hosted_secret_9876");

      // Verify hosted submit settled first reservation and upstream 502 released second reservation.
      const resRows = harness.sqlite
        .prepare(`SELECT status FROM credit_reservations WHERE user_id = ? ORDER BY created_at ASC`)
        .all("usr_doc") as Array<{ status: string }>;
      expect(resRows.map((r) => r.status)).toEqual(["settled", "released"]);
      const bal = harness.sqlite
        .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = ?`)
        .get("usr_doc") as { spent_inr: number; reserved_inr: number } | undefined;
      expect(bal?.spent_inr).toBeGreaterThan(0);
      expect(bal?.reserved_inr).toBe(0);
    } finally {
      harness.close();
    }
  });

  it("enforces hosted credit policy on Sarvam submit and poll while exempting BYOK", async () => {
    const harness = createSqliteD1Harness();
    try {
      await seedUserSession(harness, { seedActiveCredits: false });
      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        SARVAM_API_KEY: "sk_hosted_secret_9876",
      };
      const fetchMock = vi.fn<typeof fetch>(async (url) => {
        const target = String(url);
        if (target.endsWith("/parse")) {
          return new Response(JSON.stringify({ job_id: "sarvam_byok_0001", status: "pending" }), {
            status: 202,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (target.endsWith("/status")) {
          return new Response(JSON.stringify({ job_id: "sarvam_byok_0001", status: "completed" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ markdown: "BYOK content" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      });
      globalThis.fetch = fetchMock;

      const makePdfForm = (): FormData => {
        const form = new FormData();
        form.append("file", new File([PDF_BYTES], "doc.pdf", { type: "application/pdf" }));
        return form;
      };
      const authedHeaders = {
        Cookie: `__Host-session=${SESSION_TOKEN}; __Host-csrf=${CSRF_TOKEN}`,
        Origin: ORIGIN,
        "X-CSRF-Token": CSRF_TOKEN,
      };

      // 1. Disabled credits -> 402 HOSTED_CREDITS_DISABLED with zero upstream fetch calls
      seedCreditPolicy(harness, 0, new Date(Date.now() + 86_400_000).toISOString());
      const disabledPost = await callWorker(
        "/api/doc-intel/jobs",
        { method: "POST", headers: authedHeaders, body: makePdfForm() },
        env,
      );
      expect(disabledPost.status).toBe(402);
      expect(((await disabledPost.json()) as { responseCode: string }).responseCode).toBe(
        "HOSTED_CREDITS_DISABLED",
      );

      // Seed an owned hosted job and verify GET also returns 402 when hosted credits are disabled
      const now = Date.now();
      harness.sqlite
        .prepare(
          `INSERT INTO doc_intel_jobs (job_id, provider, user_id, credential_source, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run("sarvam_hosted_job_1", "sarvam", "usr_doc", "hosted", now, now + 60_000);
      const disabledPoll = await callWorker(
        "/api/doc-intel/jobs/sarvam_hosted_job_1?provider=sarvam",
        { method: "GET", headers: { Cookie: `__Host-session=${SESSION_TOKEN}` } },
        env,
      );
      expect(disabledPoll.status).toBe(402);
      expect(((await disabledPoll.json()) as { responseCode: string }).responseCode).toBe(
        "HOSTED_CREDITS_DISABLED",
      );

      // 2. Expired credits -> 402 HOSTED_CREDITS_EXPIRED on both POST and GET
      seedCreditPolicy(harness, 100, "2020-01-01T00:00:00Z");
      const expiredPost = await callWorker(
        "/api/doc-intel/jobs",
        { method: "POST", headers: authedHeaders, body: makePdfForm() },
        env,
      );
      expect(expiredPost.status).toBe(402);
      expect(((await expiredPost.json()) as { responseCode: string }).responseCode).toBe(
        "HOSTED_CREDITS_EXPIRED",
      );
      const expiredPoll = await callWorker(
        "/api/doc-intel/jobs/sarvam_hosted_job_1?provider=sarvam",
        { method: "GET", headers: { Cookie: `__Host-session=${SESSION_TOKEN}` } },
        env,
      );
      expect(expiredPoll.status).toBe(402);
      expect(((await expiredPoll.json()) as { responseCode: string }).responseCode).toBe(
        "HOSTED_CREDITS_EXPIRED",
      );

      // 3. Exhausted daily limit -> 429 DAILY_CREDIT_LIMIT_REACHED on POST
      seedCreditPolicy(harness, 10, new Date(now + 86_400_000).toISOString());
      const usageDate = new Date(now).toISOString().slice(0, 10);
      harness.sqlite
        .prepare(
          `INSERT INTO credit_balances (user_id, usage_date, spent_inr, reserved_inr, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run("usr_doc", usageDate, 10, 0, now);
      const exhaustedPost = await callWorker(
        "/api/doc-intel/jobs",
        { method: "POST", headers: authedHeaders, body: makePdfForm() },
        env,
      );
      expect(exhaustedPost.status).toBe(429);
      expect(((await exhaustedPost.json()) as { responseCode: string }).responseCode).toBe(
        "DAILY_CREDIT_LIMIT_REACHED",
      );
      const exhaustedBal = harness.sqlite
        .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = ?`)
        .get("usr_doc") as { spent_inr: number; reserved_inr: number };
      expect(exhaustedBal.spent_inr).toBe(10);
      expect(exhaustedBal.reserved_inr).toBe(0);
      const orphanRes = harness.sqlite
        .prepare(`SELECT COUNT(*) AS cnt FROM credit_reservations WHERE user_id = ?`)
        .get("usr_doc") as { cnt: number };
      expect(orphanRes.cnt).toBe(0);
      expect(fetchMock).not.toHaveBeenCalled();

      // 4. BYOK session key bypasses disabled/exhausted hosted credits on both POST and GET
      seedCreditPolicy(harness, 0, "2020-01-01T00:00:00Z");
      const byokPost = await callWorker(
        "/api/doc-intel/jobs",
        {
          method: "POST",
          headers: { ...authedHeaders, "X-Sarvam-Key": "byok_sarvam_key_1234" },
          body: makePdfForm(),
        },
        env,
      );
      expect(byokPost.status).toBe(202);
      const byokPoll = await callWorker(
        "/api/doc-intel/jobs/sarvam_byok_0001?provider=sarvam",
        {
          method: "GET",
          headers: {
            Cookie: `__Host-session=${SESSION_TOKEN}`,
            "X-Sarvam-Key": "byok_sarvam_key_1234",
          },
        },
        env,
      );
      expect(byokPoll.status).toBe(200);
    } finally {
      harness.close();
    }
  });

  it("enforces per-user D1 job ownership, credential source isolation, expiry 404, and cron cleanup", async () => {
    const harness = createSqliteD1Harness();
    try {
      await seedUserSession(harness, {
        userId: "usr_alice",
        displayName: "Alice",
        sessionToken: "sess_alice_token_001",
        csrfToken: "csrf_alice_token_001",
      });
      await seedUserSession(harness, {
        userId: "usr_bob",
        displayName: "Bob",
        sessionToken: "sess_bob_test_token_001",
        csrfToken: "csrf_bob_test_token_001",
        seedActiveCredits: false,
      });

      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        SARVAM_API_KEY: "sk_shared_hosted_key",
      };

      const fetchMock = vi.fn<typeof fetch>(async (url) => {
        const target = String(url);
        if (target.endsWith("/parse")) {
          return new Response(JSON.stringify({ job_id: "sarvam_alice_job_9911", status: "pending" }), {
            status: 202,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (target.endsWith("/status")) {
          return new Response(
            JSON.stringify({ job_id: "sarvam_alice_job_9911", status: "completed" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ markdown: "INERT_ALICE_DOC_MARKER_9911" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      });
      globalThis.fetch = fetchMock;

      // Alice submits a hosted Sarvam job -> 202
      const form = new FormData();
      form.append("file", new File([PDF_BYTES], "alice.pdf", { type: "application/pdf" }));
      const aliceSubmit = await callWorker(
        "/api/doc-intel/jobs",
        {
          method: "POST",
          headers: {
            Cookie: "__Host-session=sess_alice_token_001; __Host-csrf=csrf_alice_token_001",
            Origin: ORIGIN,
            "X-CSRF-Token": "csrf_alice_token_001",
          },
          body: form,
        },
        env,
      );
      expect(aliceSubmit.status).toBe(202);

      // Alice polls her own job -> 200 with extracted Markdown
      const alicePoll = await callWorker(
        "/api/doc-intel/jobs/sarvam_alice_job_9911?provider=sarvam",
        { method: "GET", headers: { Cookie: "__Host-session=sess_alice_token_001" } },
        env,
      );
      expect(alicePoll.status).toBe(200);
      const aliceBody = (await alicePoll.json()) as { data: { extractedMarkdown: string } };
      expect(aliceBody.data.extractedMarkdown).toBe("INERT_ALICE_DOC_MARKER_9911");

      // Reset fetch call count before negative ownership checks
      fetchMock.mockClear();

      // Bob attempts to poll Alice's jobId -> 404 JOB_NOT_FOUND with 0 upstream calls
      const bobPoll = await callWorker(
        "/api/doc-intel/jobs/sarvam_alice_job_9911?provider=sarvam",
        { method: "GET", headers: { Cookie: "__Host-session=sess_bob_test_token_001" } },
        env,
      );
      expect(bobPoll.status).toBe(404);
      const bobPollText = await bobPoll.text();
      expect(bobPollText).toContain("JOB_NOT_FOUND");
      expect(bobPollText).not.toContain("INERT_ALICE_DOC_MARKER_9911");
      expect(fetchMock).not.toHaveBeenCalled();

      // Alice attempts to cross hosted job into BYOK context -> 404 JOB_NOT_FOUND with 0 upstream calls
      const crossContextPoll = await callWorker(
        "/api/doc-intel/jobs/sarvam_alice_job_9911?provider=sarvam",
        {
          method: "GET",
          headers: {
            Cookie: "__Host-session=sess_alice_token_001",
            "X-Sarvam-Key": "byok_alice_other_key",
          },
        },
        env,
      );
      expect(crossContextPoll.status).toBe(404);
      expect(fetchMock).not.toHaveBeenCalled();

      // Bob submitting a colliding non-expired jobId is rejected (409) and cannot overwrite Alice's ownership
      const collisionForm = new FormData();
      collisionForm.append("file", new File([PDF_BYTES], "bob.pdf", { type: "application/pdf" }));
      const bobCollision = await callWorker(
        "/api/doc-intel/jobs",
        {
          method: "POST",
          headers: {
            Cookie: "__Host-session=sess_bob_test_token_001; __Host-csrf=csrf_bob_test_token_001",
            Origin: ORIGIN,
            "X-CSRF-Token": "csrf_bob_test_token_001",
          },
          body: collisionForm,
        },
        env,
      );
      expect(bobCollision.status).toBe(409);
      const ownerRow = harness.sqlite
        .prepare(`SELECT user_id FROM doc_intel_jobs WHERE provider = ? AND job_id = ?`)
        .get("sarvam", "sarvam_alice_job_9911") as { user_id: string } | undefined;
      expect(ownerRow?.user_id).toBe("usr_alice");

      // Expire Alice's job -> polling returns 404 with 0 upstream calls, and cron cleans it up
      fetchMock.mockClear();
      const past = Date.now() - 10_000;
      harness.sqlite
        .prepare(`UPDATE doc_intel_jobs SET expires_at = ? WHERE job_id = ?`)
        .run(past, "sarvam_alice_job_9911");
      harness.sqlite
        .prepare(
          `INSERT INTO doc_intel_jobs (job_id, provider, user_id, credential_source, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run("sarvam_active_job_0002", "sarvam", "usr_alice", "hosted", Date.now(), Date.now() + 600_000);

      const expiredPoll = await callWorker(
        "/api/doc-intel/jobs/sarvam_alice_job_9911?provider=sarvam",
        { method: "GET", headers: { Cookie: "__Host-session=sess_alice_token_001" } },
        env,
      );
      expect(expiredPoll.status).toBe(404);
      expect(fetchMock).not.toHaveBeenCalled();

      await expireTransientRecords(harness.db, Date.now());
      const remaining = harness.sqlite
        .prepare(`SELECT job_id FROM doc_intel_jobs ORDER BY job_id ASC`)
        .all() as Array<{ job_id: string }>;
      expect(remaining.map((r) => r.job_id)).toEqual(["sarvam_active_job_0002"]);
    } finally {
      harness.close();
    }
  });

  it("cancels oversized chunked multipart streams early with 413 PAYLOAD_TOO_LARGE and preserves 400/Azure 413", async () => {
    const harness = createSqliteD1Harness();
    try {
      await seedUserSession(harness);
      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        SARVAM_API_KEY: "sk_hosted_secret_9876",
      };
      const baseHeaders = {
        Cookie: `__Host-session=${SESSION_TOKEN}; __Host-csrf=${CSRF_TOKEN}`,
        Origin: ORIGIN,
        "X-CSRF-Token": CSRF_TOKEN,
      };

      // 1. Chunked ReadableStream without Content-Length exceeding 21 MiB (oversized file part)
      const boundary = "----PrismOarBoundaryTest001";
      const totalChunks = 30; // 30 MiB
      const chunkSize = 1024 * 1024;
      let fileChunksSent = 0;
      let fileBytesStreamed = 0;
      let fileStreamCancelled = false;
      const oversizedFileStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (fileChunksSent === 0) {
            const prefix = new TextEncoder().encode(
              `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="huge.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7\n`,
            );
            fileBytesStreamed += prefix.byteLength;
            controller.enqueue(prefix);
          }
          if (fileChunksSent >= totalChunks) {
            const suffix = new TextEncoder().encode(`\r\n--${boundary}--\r\n`);
            fileBytesStreamed += suffix.byteLength;
            controller.enqueue(suffix);
            controller.close();
            return;
          }
          fileChunksSent += 1;
          fileBytesStreamed += chunkSize;
          controller.enqueue(new Uint8Array(chunkSize).fill(65));
        },
        cancel() {
          fileStreamCancelled = true;
        },
      });

      const chunkedFileRes = await callWorker(
        "/api/doc-intel/jobs",
        {
          method: "POST",
          headers: {
            ...baseHeaders,
            "Content-Type": `multipart/form-data; boundary=${boundary}`,
          },
          body: oversizedFileStream,
          // @ts-expect-error duplex is required by Node/Undici for streaming request bodies
          duplex: "half",
        },
        env,
      );
      expect(chunkedFileRes.status).toBe(413);
      expect(((await chunkedFileRes.json()) as { responseCode: string }).responseCode).toBe(
        "PAYLOAD_TOO_LARGE",
      );
      expect(fileStreamCancelled).toBe(true);
      expect(fileBytesStreamed).toBeLessThan(totalChunks * chunkSize);

      // 2. Chunked ReadableStream without Content-Length exceeding 21 MiB (oversized non-file field)
      let fieldChunksSent = 0;
      let fieldStreamCancelled = false;
      const oversizedFieldStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (fieldChunksSent === 0) {
            controller.enqueue(
              new TextEncoder().encode(
                `--${boundary}\r\nContent-Disposition: form-data; name="language"\r\n\r\n`,
              ),
            );
          }
          if (fieldChunksSent >= totalChunks) {
            controller.enqueue(new TextEncoder().encode(`\r\n--${boundary}--\r\n`));
            controller.close();
            return;
          }
          fieldChunksSent += 1;
          controller.enqueue(new Uint8Array(chunkSize).fill(97));
        },
        cancel() {
          fieldStreamCancelled = true;
        },
      });

      const chunkedFieldRes = await callWorker(
        "/api/doc-intel/jobs",
        {
          method: "POST",
          headers: {
            ...baseHeaders,
            "Content-Type": `multipart/form-data; boundary=${boundary}`,
          },
          body: oversizedFieldStream,
          // @ts-expect-error duplex is required by Node/Undici for streaming request bodies
          duplex: "half",
        },
        env,
      );
      expect(chunkedFieldRes.status).toBe(413);
      expect(fieldStreamCancelled).toBe(true);
      expect(fieldChunksSent).toBeLessThan(totalChunks);

      // 3. Missing/malformed multipart Content-Type still returns 400 INVALID_MULTIPART
      const invalidMultipartRes = await callWorker(
        "/api/doc-intel/jobs",
        {
          method: "POST",
          headers: {
            ...baseHeaders,
            "Content-Type": "text/plain",
          },
          body: "not a multipart body",
        },
        env,
      );
      expect(invalidMultipartRes.status).toBe(400);
      expect(((await invalidMultipartRes.json()) as { responseCode: string }).responseCode).toBe(
        "INVALID_MULTIPART",
      );

      // 4. Azure upload > 10 MiB (within 21 MiB multipart cap) still returns 413 FILE_TOO_LARGE
      const elevenMbPdf = new Uint8Array(11 * 1024 * 1024);
      elevenMbPdf.set(PDF_BYTES, 0);
      const azureLargeForm = new FormData();
      azureLargeForm.append(
        "file",
        new File([elevenMbPdf], "large-azure.pdf", { type: "application/pdf" }),
      );
      azureLargeForm.append("provider", "azure");
      const azureTooLargeRes = await callWorker(
        "/api/doc-intel/jobs",
        {
          method: "POST",
          headers: baseHeaders,
          body: azureLargeForm,
        },
        env,
      );
      expect(azureTooLargeRes.status).toBe(413);
      const azureTooLargeBody = (await azureTooLargeRes.json()) as {
        responseCode: string;
        message: string;
      };
      expect(azureTooLargeBody.responseCode).toBe("FILE_TOO_LARGE");
      expect(azureTooLargeBody.message).toContain("Azure");
    } finally {
      harness.close();
    }
  });

  it("rejects invalid provider with HTTP 400, sends raw binary to Azure, and records debugInfo on upstream 502", async () => {
    const harness = createSqliteD1Harness();
    try {
      await seedUserSession(harness);
      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        SARVAM_API_KEY: "sk_hosted_secret_9876",
      };
      const baseHeaders = {
        Cookie: `__Host-session=${SESSION_TOKEN}; __Host-csrf=${CSRF_TOKEN}`,
        Origin: ORIGIN,
        "X-CSRF-Token": CSRF_TOKEN,
      };

      // 1. Invalid provider on POST -> 400 INVALID_PROVIDER
      const badPostForm = new FormData();
      badPostForm.append("file", new File([PDF_BYTES], "doc.pdf", { type: "application/pdf" }));
      badPostForm.append("provider", "bogus-provider");
      const badPost = await callWorker(
        "/api/doc-intel/jobs",
        { method: "POST", headers: baseHeaders, body: badPostForm },
        env,
      );
      expect(badPost.status).toBe(400);
      expect(((await badPost.json()) as { responseCode: string }).responseCode).toBe(
        "INVALID_PROVIDER",
      );

      // 2. Invalid provider on GET -> 400 INVALID_PROVIDER
      const badGet = await callWorker(
        "/api/doc-intel/jobs/sarvam_job_0001?provider=bogus-provider",
        { method: "GET", headers: { Cookie: `__Host-session=${SESSION_TOKEN}` } },
        env,
      );
      expect(badGet.status).toBe(400);
      expect(((await badGet.json()) as { responseCode: string }).responseCode).toBe(
        "INVALID_PROVIDER",
      );

      // 3. Valid Azure upload forwards raw binary Blob with Content-Type: application/pdf (no base64 JSON)
      let seenAzureContentType = "";
      let seenAzureBodyBytes: Uint8Array | null = null;
      globalThis.fetch = vi.fn<typeof fetch>(async (_url, init) => {
        seenAzureContentType = new Headers(init?.headers).get("Content-Type") ?? "";
        expect(init?.body).toBeInstanceOf(Blob);
        seenAzureBodyBytes = new Uint8Array(await (init?.body as Blob).arrayBuffer());
        return new Response(null, {
          status: 202,
          headers: {
            "Operation-Location":
              "https://contoso.cognitiveservices.azure.com/documentintelligence/documentModels/prebuilt-layout/analyzeResults/res_bin1234567?api-version=2024-11-30",
          },
        });
      });
      const azureForm = new FormData();
      azureForm.append("file", new File([PDF_BYTES], "binary.pdf", { type: "application/pdf" }));
      azureForm.append("provider", "azure");
      const azureSubmit = await callWorker(
        "/api/doc-intel/jobs",
        {
          method: "POST",
          headers: {
            ...baseHeaders,
            "X-Azure-Doc-Endpoint": "https://contoso.cognitiveservices.azure.com",
            "X-Azure-Doc-Key": "azure_secret_key_12345",
          },
          body: azureForm,
        },
        env,
      );
      expect(azureSubmit.status).toBe(202);
      expect(seenAzureContentType).toBe("application/pdf");
      expect(seenAzureBodyBytes).toEqual(PDF_BYTES);

      // 4. Upstream 502 on submit and poll records debug_json in request_logs
      const pendingLogs: Array<Promise<unknown>> = [];
      const mockCtx = {
        waitUntil(promise: Promise<unknown>): void {
          pendingLogs.push(promise);
        },
        passThroughOnException(): void {},
        props: {},
      } as ExecutionContext;
      globalThis.fetch = vi.fn<typeof fetch>(async () => new Response("upstream fail", { status: 503 }));
      const failPostForm = new FormData();
      failPostForm.append("file", new File([PDF_BYTES], "fail.pdf", { type: "application/pdf" }));
      const failPost = await worker.fetch(
        new Request(`${ORIGIN}/api/doc-intel/jobs`, {
          method: "POST",
          headers: baseHeaders,
          body: failPostForm,
        }),
        env,
        mockCtx,
      );
      expect(failPost.status).toBe(502);

      const failPoll = await worker.fetch(
        new Request(`${ORIGIN}/api/doc-intel/jobs/res_bin1234567?provider=azure`, {
          method: "GET",
          headers: {
            Cookie: `__Host-session=${SESSION_TOKEN}`,
            "X-Azure-Doc-Endpoint": "https://contoso.cognitiveservices.azure.com",
            "X-Azure-Doc-Key": "azure_secret_key_12345",
          },
        }),
        env,
        mockCtx,
      );
      expect(failPoll.status).toBe(502);
      await Promise.all(pendingLogs);

      const logRows = harness.sqlite
        .prepare(`SELECT route, status_code, debug_json FROM request_logs WHERE status_code = 502 ORDER BY created_at ASC`)
        .all() as Array<{ route: string; status_code: number; debug_json: string | null }>;
      expect(logRows.length).toBeGreaterThanOrEqual(2);
      const submitDebug = JSON.parse(logRows[0]?.debug_json ?? "{}") as Record<string, unknown>;
      const pollDebug = JSON.parse(logRows[1]?.debug_json ?? "{}") as Record<string, unknown>;
      expect(submitDebug["stage"]).toBe("doc_intel_submit");
      expect(submitDebug["upstreamStatus"]).toBe(503);
      expect(pollDebug["stage"]).toBe("doc_intel_poll");
      expect(pollDebug["upstreamStatus"]).toBe(503);
    } finally {
      harness.close();
    }
  });

  it("executes 5 D1 RPCs on hosted POST /api/doc-intel/jobs and rolls back reserved_inr atomically on forced batch failure", async () => {
    const harness = createSqliteD1Harness();
    let d1RpcCount = 0;
    const rawStmtMap = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
    const wrapStmt = (stmt: D1PreparedStatement): D1PreparedStatement => {
      const wrapped: D1PreparedStatement = {
        bind(...values: unknown[]): D1PreparedStatement {
          return wrapStmt(stmt.bind(...values));
        },
        async first<T = unknown>(colName?: string): Promise<T | null> {
          d1RpcCount += 1;
          return colName !== undefined ? stmt.first<T>(colName) : stmt.first<T>();
        },
        async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
          d1RpcCount += 1;
          return stmt.run<T>();
        },
        async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
          d1RpcCount += 1;
          return stmt.all<T>();
        },
        raw: (async (options?: { columnNames?: boolean }): Promise<unknown[]> => {
          d1RpcCount += 1;
          return options?.columnNames
            ? stmt.raw({ columnNames: true })
            : stmt.raw({ columnNames: false });
        }) as D1PreparedStatement["raw"],
      };
      rawStmtMap.set(wrapped, stmt);
      return wrapped;
    };

    const countingDb: D1Database = {
      prepare(query: string): D1PreparedStatement {
        return wrapStmt(harness.db.prepare(query));
      },
      async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
        d1RpcCount += 1;
        return harness.db.batch<T>(statements.map((s) => rawStmtMap.get(s) ?? s));
      },
      async exec(query: string): Promise<D1ExecResult> {
        d1RpcCount += 1;
        return harness.db.exec(query);
      },
      withSession(): D1DatabaseSession {
        return harness.db.withSession();
      },
      async dump(): Promise<ArrayBuffer> {
        return harness.db.dump();
      },
    };

    try {
      await seedUserSession(harness);
      const env: AppEnv = {
        DB: countingDb,
        APP_ORIGIN: ORIGIN,
        SARVAM_API_KEY: "sk_hosted_secret_9876",
        CREDENTIAL_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      };
      const baseHeaders = {
        Cookie: `__Host-session=${SESSION_TOKEN}; __Host-csrf=${CSRF_TOKEN}`,
        Origin: ORIGIN,
        "X-CSRF-Token": CSRF_TOKEN,
      };

      globalThis.fetch = vi.fn<typeof fetch>(async () =>
        new Response(JSON.stringify({ job_id: "sarvam_job_rpc_001", status: "pending" }), {
          status: 202,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const form = new FormData();
      form.append("file", new File([PDF_BYTES], "notes.pdf", { type: "application/pdf" }));
      form.append("language", "en-IN");

      d1RpcCount = 0;
      const submitRes = await callWorker(
        "/api/doc-intel/jobs",
        { method: "POST", headers: baseHeaders, body: form },
        env,
      );
      expect(submitRes.status).toBe(202);
      expect(d1RpcCount).toBe(5);

      // Force failure on credit_reservations INSERT and verify zero reserved_inr leak.
      harness.sqlite.exec(`
        CREATE TRIGGER fail_doc_credit_reservation
        BEFORE INSERT ON credit_reservations
        BEGIN
          SELECT RAISE(ABORT, 'forced reservation failure');
        END;
      `);

      const balBefore = harness.sqlite
        .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = ?`)
        .get("usr_doc") as { spent_inr: number; reserved_inr: number };

      const failForm = new FormData();
      failForm.append("file", new File([PDF_BYTES], "fail-res.pdf", { type: "application/pdf" }));
      failForm.append("language", "en-IN");

      const failRes = await callWorker(
        "/api/doc-intel/jobs",
        { method: "POST", headers: baseHeaders, body: failForm },
        env,
      );
      expect(failRes.status).toBe(502);

      const balAfter = harness.sqlite
        .prepare(`SELECT spent_inr, reserved_inr FROM credit_balances WHERE user_id = ?`)
        .get("usr_doc") as { spent_inr: number; reserved_inr: number };
      expect(balAfter.reserved_inr).toBe(balBefore.reserved_inr);
      expect(balAfter.spent_inr).toBe(balBefore.spent_inr);
    } finally {
      harness.close();
    }
  });

  it("rejects non-conforming Sarvam submit job_id with 502, releases credits, and writes no ownership row", async () => {
    const harness = createSqliteD1Harness();
    try {
      await seedUserSession(harness);
      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        SARVAM_API_KEY: "sk_hosted_secret_9876",
      };
      globalThis.fetch = vi.fn<typeof fetch>(async () =>
        new Response(JSON.stringify({ job_id: "bad/id", status: "pending" }), {
          status: 202,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const form = new FormData();
      form.append("file", new File([PDF_BYTES], "notes.pdf", { type: "application/pdf" }));
      const res = await callWorker(
        "/api/doc-intel/jobs",
        {
          method: "POST",
          headers: {
            Cookie: `__Host-session=${SESSION_TOKEN}; __Host-csrf=${CSRF_TOKEN}`,
            Origin: ORIGIN,
            "X-CSRF-Token": CSRF_TOKEN,
          },
          body: form,
        },
        env,
      );
      expect(res.status).toBe(502);
      const body = (await res.json()) as { responseCode: string };
      expect(body.responseCode).toBe("DOC_INTEL_UPSTREAM_FAILED");

      const jobRows = harness.sqlite
        .prepare(`SELECT job_id FROM doc_intel_jobs`)
        .all() as Array<{ job_id: string }>;
      expect(jobRows).toHaveLength(0);

      const resRows = harness.sqlite
        .prepare(`SELECT status FROM credit_reservations WHERE user_id = ?`)
        .all("usr_doc") as Array<{ status: string }>;
      expect(resRows.map((r) => r.status)).toEqual(["released"]);
    } finally {
      harness.close();
    }
  });

  it("returns 202 without releasing reservation when credit settlement throws after job ownership is recorded", async () => {
    const harness = createSqliteD1Harness();
    try {
      await seedUserSession(harness);
      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        SARVAM_API_KEY: "sk_hosted_secret_9876",
      };
      globalThis.fetch = vi.fn<typeof fetch>(async () =>
        new Response(JSON.stringify({ job_id: "sarvam_settle_err_001", status: "pending" }), {
          status: 202,
          headers: { "Content-Type": "application/json" },
        }),
      );

      harness.sqlite.exec(`
        CREATE TRIGGER fail_doc_credit_settle
        BEFORE UPDATE ON credit_reservations
        WHEN NEW.status = 'settled'
        BEGIN
          SELECT RAISE(ABORT, 'forced settlement failure');
        END;
      `);

      const pendingLogs: Array<Promise<unknown>> = [];
      const mockCtx = {
        waitUntil(promise: Promise<unknown>): void {
          pendingLogs.push(promise);
        },
        passThroughOnException(): void {},
        props: {},
      } as ExecutionContext;

      const form = new FormData();
      form.append("file", new File([PDF_BYTES], "notes.pdf", { type: "application/pdf" }));
      const res = await worker.fetch(
        new Request(`${ORIGIN}/api/doc-intel/jobs`, {
          method: "POST",
          headers: {
            Cookie: `__Host-session=${SESSION_TOKEN}; __Host-csrf=${CSRF_TOKEN}`,
            Origin: ORIGIN,
            "X-CSRF-Token": CSRF_TOKEN,
          },
          body: form,
        }),
        env,
        mockCtx,
      );
      expect(res.status).toBe(202);
      const body = (await res.json()) as { data: { jobId: string } };
      expect(body.data.jobId).toBe("sarvam_settle_err_001");
      await Promise.all(pendingLogs);

      const resRow = harness.sqlite
        .prepare(`SELECT status FROM credit_reservations WHERE user_id = ?`)
        .get("usr_doc") as { status: string } | undefined;
      expect(resRow?.status).toBe("reserved");

      const logRow = harness.sqlite
        .prepare(`SELECT debug_json FROM request_logs WHERE status_code = 202 ORDER BY created_at DESC LIMIT 1`)
        .get() as { debug_json: string | null } | undefined;
      const debugObj = JSON.parse(logRow?.debug_json ?? "{}") as Record<string, unknown>;
      expect(debugObj["stage"]).toBe("doc_intel_credit_settle");
    } finally {
      harness.close();
    }
  });

  it("treats whitespace-only X-Sarvam-Key as absent and enforces hosted credit policy", async () => {
    const harness = createSqliteD1Harness();
    try {
      await seedUserSession(harness, { seedActiveCredits: false });
      seedCreditPolicy(harness, 0, new Date(Date.now() + 86_400_000).toISOString());
      const env: AppEnv = {
        DB: harness.db,
        APP_ORIGIN: ORIGIN,
        SARVAM_API_KEY: "sk_hosted_secret_9876",
      };
      const fetchMock = vi.fn<typeof fetch>();
      globalThis.fetch = fetchMock;

      const form = new FormData();
      form.append("file", new File([PDF_BYTES], "notes.pdf", { type: "application/pdf" }));
      const res = await callWorker(
        "/api/doc-intel/jobs",
        {
          method: "POST",
          headers: {
            Cookie: `__Host-session=${SESSION_TOKEN}; __Host-csrf=${CSRF_TOKEN}`,
            Origin: ORIGIN,
            "X-CSRF-Token": CSRF_TOKEN,
            "X-Sarvam-Key": "   \t  ",
          },
          body: form,
        },
        env,
      );
      expect(res.status).toBe(402);
      const body = (await res.json()) as { responseCode: string };
      expect(body.responseCode).toBe("HOSTED_CREDITS_DISABLED");
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      harness.close();
    }
  });

  it("batches doc-intel preflight reads, skips user_preferences on explicit provider, enforces BYOK/hosted parity, and streams multipart without readBoundedBytes", async () => {
    const harness = createSqliteD1Harness();
    const TEST_ENC_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
    let d1RpcCount = 0;
    const executedSql: string[] = [];
    const rawStmtMap = new WeakMap<D1PreparedStatement, { raw: D1PreparedStatement; sql: string }>();
    const wrapStmt = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => {
      const wrapped: D1PreparedStatement = {
        bind(...values: unknown[]): D1PreparedStatement {
          return wrapStmt(stmt.bind(...values), sql);
        },
        async first<T = unknown>(colName?: string): Promise<T | null> {
          d1RpcCount += 1;
          executedSql.push(sql);
          return colName !== undefined ? stmt.first<T>(colName) : stmt.first<T>();
        },
        async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
          d1RpcCount += 1;
          executedSql.push(sql);
          return stmt.run<T>();
        },
        async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
          d1RpcCount += 1;
          executedSql.push(sql);
          return stmt.all<T>();
        },
        raw: (async (options?: { columnNames?: boolean }): Promise<unknown[]> => {
          d1RpcCount += 1;
          executedSql.push(sql);
          return options?.columnNames
            ? stmt.raw({ columnNames: true })
            : stmt.raw({ columnNames: false });
        }) as D1PreparedStatement["raw"],
      };
      rawStmtMap.set(wrapped, { raw: stmt, sql });
      return wrapped;
    };

    const countingDb: D1Database = {
      prepare(query: string): D1PreparedStatement {
        return wrapStmt(harness.db.prepare(query), query);
      },
      async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
        d1RpcCount += 1;
        return harness.db.batch<T>(
          statements.map((s) => {
            const entry = rawStmtMap.get(s);
            if (entry !== undefined) {
              executedSql.push(entry.sql);
              return entry.raw;
            }
            return s;
          }),
        );
      },
      async exec(query: string): Promise<D1ExecResult> {
        d1RpcCount += 1;
        executedSql.push(query);
        return harness.db.exec(query);
      },
      withSession(): D1DatabaseSession {
        return harness.db.withSession();
      },
      async dump(): Promise<ArrayBuffer> {
        return harness.db.dump();
      },
    };

    const resetCounters = (): void => {
      d1RpcCount = 0;
      executedSql.length = 0;
    };

    try {
      await seedUserSession(harness);
      const env: AppEnv = {
        DB: countingDb,
        APP_ORIGIN: ORIGIN,
        SARVAM_API_KEY: "sk_hosted_secret_9876",
        CREDENTIAL_ENCRYPTION_KEY: TEST_ENC_KEY,
      };
      const baseHeaders = {
        Cookie: `__Host-session=${SESSION_TOKEN}; __Host-csrf=${CSRF_TOKEN}`,
        Origin: ORIGIN,
        "X-CSRF-Token": CSRF_TOKEN,
      };

      const readBoundedBytesSpy = vi.spyOn(httpUtils, "readBoundedBytes");

      let nextSarvamJobId = "sarvam_batch_0001";
      let seenSarvamKey = "";
      globalThis.fetch = vi.fn<typeof fetch>(async (url, init) => {
        const target = String(url);
        seenSarvamKey = new Headers(init?.headers).get("api-subscription-key") ?? "";
        if (target.endsWith("/parse")) {
          return new Response(JSON.stringify({ job_id: nextSarvamJobId, status: "pending" }), {
            status: 202,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (target.endsWith("/status")) {
          return new Response(
            JSON.stringify({ job_id: nextSarvamJobId, status: "completed" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (target.includes("cognitiveservices.azure.com")) {
          if (init?.method === "POST") {
            return new Response(null, {
              status: 202,
              headers: {
                "Operation-Location":
                  "https://contoso.cognitiveservices.azure.com/documentintelligence/documentModels/prebuilt-layout/analyzeResults/azure_pref_job_1?api-version=2024-11-30",
              },
            });
          }
          return new Response(
            JSON.stringify({ status: "succeeded", analyzeResult: { content: "Azure Pref Content" } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ markdown: "Batched Markdown" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      });

      // 1. Hosted POST with explicit provider=sarvam skips user_preferences, uses 5 total D1 RPCs,
      // and streams multipart directly without calling readBoundedBytes.
      resetCounters();
      const explicitForm = new FormData();
      explicitForm.append("file", new File([PDF_BYTES], "explicit.pdf", { type: "application/pdf" }));
      explicitForm.append("provider", "sarvam");
      const explicitPost = await callWorker(
        "/api/doc-intel/jobs",
        { method: "POST", headers: baseHeaders, body: explicitForm },
        env,
      );
      expect(explicitPost.status).toBe(202);
      expect(d1RpcCount).toBe(5);
      expect(executedSql.some((sql) => sql.includes("user_preferences"))).toBe(false);
      expect(readBoundedBytesSpy).not.toHaveBeenCalled();

      // 2. Hosted GET with explicit provider=sarvam uses exactly 2 D1 RPCs (session + 1 batch)
      // and 0 user_preferences reads.
      resetCounters();
      const explicitPoll = await callWorker(
        "/api/doc-intel/jobs/sarvam_batch_0001?provider=sarvam",
        { method: "GET", headers: { Cookie: `__Host-session=${SESSION_TOKEN}` } },
        env,
      );
      expect(explicitPoll.status).toBe(200);
      expect(d1RpcCount).toBe(2);
      expect(executedSql.some((sql) => sql.includes("user_preferences"))).toBe(false);

      // 3. Invalid provider on POST and GET returns 400 INVALID_PROVIDER with 0 user_preferences reads.
      resetCounters();
      const badPostForm = new FormData();
      badPostForm.append("file", new File([PDF_BYTES], "bad.pdf", { type: "application/pdf" }));
      badPostForm.append("provider", "invalid_prov");
      const badPost = await callWorker(
        "/api/doc-intel/jobs",
        { method: "POST", headers: baseHeaders, body: badPostForm },
        env,
      );
      expect(badPost.status).toBe(400);
      expect(d1RpcCount).toBe(1);
      expect(executedSql.some((sql) => sql.includes("user_preferences"))).toBe(false);

      resetCounters();
      const badGet = await callWorker(
        "/api/doc-intel/jobs/sarvam_batch_0001?provider=invalid_prov",
        { method: "GET", headers: { Cookie: `__Host-session=${SESSION_TOKEN}` } },
        env,
      );
      expect(badGet.status).toBe(400);
      expect(d1RpcCount).toBe(1);
      expect(executedSql.some((sql) => sql.includes("user_preferences"))).toBe(false);

      // 4. Omitted provider on GET batches user_preferences + doc_intel_jobs + auth in 2 total D1 RPCs.
      resetCounters();
      const omittedPoll = await callWorker(
        "/api/doc-intel/jobs/sarvam_batch_0001",
        { method: "GET", headers: { Cookie: `__Host-session=${SESSION_TOKEN}` } },
        env,
      );
      expect(omittedPoll.status).toBe(200);
      expect(d1RpcCount).toBe(2);
      expect(executedSql.some((sql) => sql.includes("user_preferences"))).toBe(true);

      // 5. Omitted provider with user_preferences.doc_intel_provider = 'azure' routes POST and GET to Azure.
      harness.sqlite
        .prepare(
          `INSERT INTO user_preferences (user_id, doc_intel_provider, updated_at)
           VALUES (?, 'azure', ?)
           ON CONFLICT(user_id) DO UPDATE SET doc_intel_provider = 'azure'`,
        )
        .run("usr_doc", Date.now());
      const azureHeaders = {
        "X-Azure-Doc-Endpoint": "https://contoso.cognitiveservices.azure.com",
        "X-Azure-Doc-Key": "azure_secret_key_12345",
      };
      resetCounters();
      const omittedAzureForm = new FormData();
      omittedAzureForm.append("file", new File([PDF_BYTES], "az.pdf", { type: "application/pdf" }));
      const omittedAzurePost = await callWorker(
        "/api/doc-intel/jobs",
        { method: "POST", headers: { ...baseHeaders, ...azureHeaders }, body: omittedAzureForm },
        env,
      );
      expect(omittedAzurePost.status).toBe(202);
      expect(d1RpcCount).toBe(3); // session + preflight batch + recordDocIntelJobOwnership

      resetCounters();
      const omittedAzurePoll = await callWorker(
        "/api/doc-intel/jobs/azure_pref_job_1",
        { method: "GET", headers: { Cookie: `__Host-session=${SESSION_TOKEN}`, ...azureHeaders } },
        env,
      );
      expect(omittedAzurePoll.status).toBe(200);
      expect(d1RpcCount).toBe(2);

      // 6. Explicit azure GET queries only doc_intel_jobs (0 user_preferences, 0 byok_credentials, 0 app_settings).
      resetCounters();
      const explicitAzurePoll = await callWorker(
        "/api/doc-intel/jobs/azure_pref_job_1?provider=azure",
        { method: "GET", headers: { Cookie: `__Host-session=${SESSION_TOKEN}`, ...azureHeaders } },
        env,
      );
      expect(explicitAzurePoll.status).toBe(200);
      expect(d1RpcCount).toBe(2);
      expect(executedSql.some((sql) => sql.includes("user_preferences"))).toBe(false);
      expect(executedSql.some((sql) => sql.includes("byok_credentials"))).toBe(false);
      expect(executedSql.some((sql) => sql.includes("app_settings"))).toBe(false);

      // 7. Explicit sarvam with byok_session skips byok_credentials and app_settings on both POST and GET.
      nextSarvamJobId = "sarvam_byok_sess_1";
      resetCounters();
      const sessionByokForm = new FormData();
      sessionByokForm.append("file", new File([PDF_BYTES], "byok.pdf", { type: "application/pdf" }));
      sessionByokForm.append("provider", "sarvam");
      const sessionByokPost = await callWorker(
        "/api/doc-intel/jobs",
        {
          method: "POST",
          headers: { ...baseHeaders, "X-Sarvam-Key": "byok_session_doc_key" },
          body: sessionByokForm,
        },
        env,
      );
      expect(sessionByokPost.status).toBe(202);
      expect(d1RpcCount).toBe(2); // session + recordDocIntelJobOwnership
      expect(executedSql.some((sql) => sql.includes("byok_credentials"))).toBe(false);
      expect(executedSql.some((sql) => sql.includes("app_settings"))).toBe(false);

      resetCounters();
      const sessionByokPoll = await callWorker(
        "/api/doc-intel/jobs/sarvam_byok_sess_1?provider=sarvam",
        {
          method: "GET",
          headers: {
            Cookie: `__Host-session=${SESSION_TOKEN}`,
            "X-Sarvam-Key": "byok_session_doc_key",
          },
        },
        env,
      );
      expect(sessionByokPoll.status).toBe(200);
      expect(d1RpcCount).toBe(2);
      expect(executedSql.some((sql) => sql.includes("byok_credentials"))).toBe(false);
      expect(executedSql.some((sql) => sql.includes("app_settings"))).toBe(false);

      // 8. Saved BYOK decrypts with AAD and bypasses disabled hosted credits on POST and GET.
      seedCreditPolicy(harness, 0, "2020-01-01T00:00:00Z");
      const encrypted = await encryptWithAad("byok_saved_doc_key_99", TEST_ENC_KEY, "usr_doc");
      const now = Date.now();
      harness.sqlite
        .prepare(
          `INSERT INTO byok_credentials (user_id, ciphertext, iv, key_version, plan_tier, max_output_tokens, preferred_model, expires_at, updated_at)
           VALUES (?, ?, ?, 'v1', 'payg', 4096, 'sarvam-105b', ?, ?)`,
        )
        .run("usr_doc", encrypted.ciphertext, encrypted.iv, now + 86_400_000, now);

      nextSarvamJobId = "sarvam_byok_saved_1";
      resetCounters();
      const savedByokForm = new FormData();
      savedByokForm.append("file", new File([PDF_BYTES], "saved.pdf", { type: "application/pdf" }));
      savedByokForm.append("provider", "sarvam");
      const savedByokPost = await callWorker(
        "/api/doc-intel/jobs",
        { method: "POST", headers: baseHeaders, body: savedByokForm },
        env,
      );
      expect(savedByokPost.status).toBe(202);
      expect(seenSarvamKey).toBe("byok_saved_doc_key_99");
      expect(d1RpcCount).toBe(3); // session + preflight batch + recordDocIntelJobOwnership

      resetCounters();
      const savedByokPoll = await callWorker(
        "/api/doc-intel/jobs/sarvam_byok_saved_1?provider=sarvam",
        { method: "GET", headers: { Cookie: `__Host-session=${SESSION_TOKEN}` } },
        env,
      );
      expect(savedByokPoll.status).toBe(200);
      expect(seenSarvamKey).toBe("byok_saved_doc_key_99");
      expect(d1RpcCount).toBe(2);
    } finally {
      harness.close();
    }
  });

  it("returns HTTP 502 DOC_INTEL_RESULT_TOO_LARGE (retryable: false) on >2 MiB poll payloads with debug logging and 2 D1 RPCs", async () => {
    const harness = createSqliteD1Harness();
    let d1RpcCount = 0;
    const rawStmtMap = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
    const wrapStmt = (stmt: D1PreparedStatement): D1PreparedStatement => {
      const wrapped: D1PreparedStatement = {
        bind(...values: unknown[]): D1PreparedStatement {
          return wrapStmt(stmt.bind(...values));
        },
        async first<T = unknown>(colName?: string): Promise<T | null> {
          d1RpcCount += 1;
          return colName !== undefined ? stmt.first<T>(colName) : stmt.first<T>();
        },
        async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
          d1RpcCount += 1;
          return stmt.run<T>();
        },
        async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
          d1RpcCount += 1;
          return stmt.all<T>();
        },
        raw: (async (options?: { columnNames?: boolean }): Promise<unknown[]> => {
          d1RpcCount += 1;
          return options?.columnNames
            ? stmt.raw({ columnNames: true })
            : stmt.raw({ columnNames: false });
        }) as D1PreparedStatement["raw"],
      };
      rawStmtMap.set(wrapped, stmt);
      return wrapped;
    };

    const countingDb: D1Database = {
      prepare(query: string): D1PreparedStatement {
        return wrapStmt(harness.db.prepare(query));
      },
      async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
        d1RpcCount += 1;
        return harness.db.batch<T>(statements.map((s) => rawStmtMap.get(s) ?? s));
      },
      async exec(query: string): Promise<D1ExecResult> {
        d1RpcCount += 1;
        return harness.db.exec(query);
      },
      withSession(): D1DatabaseSession {
        return harness.db.withSession();
      },
      async dump(): Promise<ArrayBuffer> {
        return harness.db.dump();
      },
    };

    try {
      await seedUserSession(harness);
      const now = Date.now();
      harness.sqlite
        .prepare(
          `INSERT INTO doc_intel_jobs (job_id, provider, user_id, credential_source, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run("sarvam_oversized_001", "sarvam", "usr_doc", "hosted", now, now + 600_000);
      harness.sqlite
        .prepare(
          `INSERT INTO doc_intel_jobs (job_id, provider, user_id, credential_source, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run("azure_oversized_001", "azure", "usr_doc", "azure_byok", now, now + 600_000);

      const env: AppEnv = {
        DB: countingDb,
        APP_ORIGIN: ORIGIN,
        SARVAM_API_KEY: "sk_hosted_secret_9876",
      };

      const pendingLogs: Array<Promise<unknown>> = [];
      const mockCtx = {
        waitUntil(promise: Promise<unknown>): void {
          pendingLogs.push(promise);
        },
        passThroughOnException(): void {},
        props: {},
      } as ExecutionContext;

      const TWO_MIB = 2 * 1024 * 1024;

      // 1. Sarvam /results exceeding 2 MiB -> 502 DOC_INTEL_RESULT_TOO_LARGE, retryable: false, 2 D1 RPCs
      globalThis.fetch = vi.fn<typeof fetch>(async (url) => {
        if (String(url).endsWith("/status")) {
          return new Response(
            JSON.stringify({ job_id: "sarvam_oversized_001", status: "completed" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("{}", {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(TWO_MIB + 1),
          },
        });
      });

      d1RpcCount = 0;
      const sarvamCountRes = await callWorker(
        "/api/doc-intel/jobs/sarvam_oversized_001?provider=sarvam",
        { method: "GET", headers: { Cookie: `__Host-session=${SESSION_TOKEN}` } },
        env,
      );
      expect(sarvamCountRes.status).toBe(502);
      expect(d1RpcCount).toBe(2);

      const sarvamRes = await worker.fetch(
        new Request(`${ORIGIN}/api/doc-intel/jobs/sarvam_oversized_001?provider=sarvam`, {
          method: "GET",
          headers: { Cookie: `__Host-session=${SESSION_TOKEN}` },
        }),
        env,
        mockCtx,
      );
      expect(sarvamRes.status).toBe(502);
      const sarvamBody = (await sarvamRes.json()) as {
        responseCode: string;
        message: string;
        error: { code: string; retryable: boolean } | null;
      };
      expect(sarvamBody.responseCode).toBe("DOC_INTEL_RESULT_TOO_LARGE");
      expect(sarvamBody.error?.retryable).toBe(false);
      expect(sarvamBody.message.length).toBeGreaterThan(0);

      // 2. Azure poll exceeding 2 MiB (chunked) -> 502 DOC_INTEL_RESULT_TOO_LARGE, retryable: false, 2 D1 RPCs
      globalThis.fetch = vi.fn<typeof fetch>(async () => {
        let emitted = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            emitted += 1;
            if (emitted > 8) {
              controller.close();
              return;
            }
            controller.enqueue(new Uint8Array(512 * 1024).fill(65));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      });

      const azureReqHeaders = {
        Cookie: `__Host-session=${SESSION_TOKEN}`,
        "X-Azure-Doc-Endpoint": "https://contoso.cognitiveservices.azure.com",
        "X-Azure-Doc-Key": "azure_secret_key_12345",
      };
      d1RpcCount = 0;
      const azureCountRes = await callWorker(
        "/api/doc-intel/jobs/azure_oversized_001?provider=azure",
        { method: "GET", headers: azureReqHeaders },
        env,
      );
      expect(azureCountRes.status).toBe(502);
      expect(d1RpcCount).toBe(2);

      const azureRes = await worker.fetch(
        new Request(`${ORIGIN}/api/doc-intel/jobs/azure_oversized_001?provider=azure`, {
          method: "GET",
          headers: azureReqHeaders,
        }),
        env,
        mockCtx,
      );
      expect(azureRes.status).toBe(502);
      const azureBody = (await azureRes.json()) as {
        responseCode: string;
        message: string;
        error: { code: string; retryable: boolean } | null;
      };
      expect(azureBody.responseCode).toBe("DOC_INTEL_RESULT_TOO_LARGE");
      expect(azureBody.error?.retryable).toBe(false);

      // 3. Other upstream failures still return 502 DOC_INTEL_UPSTREAM_FAILED with retryable: true
      globalThis.fetch = vi.fn<typeof fetch>(async () => new Response("upstream error", { status: 503 }));
      d1RpcCount = 0;
      const genericErrRes = await callWorker(
        "/api/doc-intel/jobs/sarvam_oversized_001?provider=sarvam",
        { method: "GET", headers: { Cookie: `__Host-session=${SESSION_TOKEN}` } },
        env,
      );
      expect(genericErrRes.status).toBe(502);
      const genericErrBody = (await genericErrRes.json()) as {
        responseCode: string;
        error: { code: string; retryable: boolean } | null;
      };
      expect(genericErrBody.responseCode).toBe("DOC_INTEL_UPSTREAM_FAILED");
      expect(genericErrBody.error?.retryable).toBe(true);
      expect(d1RpcCount).toBe(2);

      await Promise.all(pendingLogs);
      const logRows = harness.sqlite
        .prepare(
          `SELECT debug_json FROM request_logs WHERE status_code = 502 ORDER BY created_at ASC`,
        )
        .all() as Array<{ debug_json: string | null }>;
      expect(logRows.length).toBeGreaterThanOrEqual(2);
      const sarvamDebug = JSON.parse(logRows[0]?.debug_json ?? "{}") as Record<string, unknown>;
      const azureDebug = JSON.parse(logRows[1]?.debug_json ?? "{}") as Record<string, unknown>;
      expect(sarvamDebug["stage"]).toBe("doc_intel_poll");
      expect(sarvamDebug["provider"]).toBe("sarvam");
      expect(sarvamDebug["errorName"]).toBe("ResponseSizeLimitError");
      expect(azureDebug["stage"]).toBe("doc_intel_poll");
      expect(azureDebug["provider"]).toBe("azure");
      expect(azureDebug["errorName"]).toBe("ResponseSizeLimitError");
    } finally {
      harness.close();
    }
  });
});
