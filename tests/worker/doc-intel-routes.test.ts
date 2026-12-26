import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../../src/worker/crypto.js";
import type { AppEnv } from "../../src/worker/env.js";
import worker from "../../src/worker/index.js";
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

async function seedUserSession(harness: SqliteD1Harness): Promise<void> {
  const now = Date.now();
  const [tokenHash, csrfHash] = await Promise.all([
    sha256Hex(SESSION_TOKEN),
    sha256Hex(CSRF_TOKEN),
  ]);
  harness.sqlite
    .prepare(`INSERT INTO users (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)`)
    .run("usr_doc", "Learner", now, now);
  harness.sqlite
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, csrf_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`,
    )
    .run(tokenHash, "usr_doc", csrfHash, now + 86_400_000, now);
}

describe("Document AI Worker routes", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("enforces authentication, CSRF, 100 MB Content-Length ceiling, magic bytes, and valid BCP-47 language", async () => {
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
            "Content-Length": String(100 * 1024 * 1024 + 1),
          },
        },
        env,
      );
      expect(oversized.status).toBe(413);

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
    } finally {
      harness.close();
    }
  });
});
