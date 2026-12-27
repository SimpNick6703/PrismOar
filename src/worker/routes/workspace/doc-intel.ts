import type { Hono } from "hono";
import { errorEnvelope, okEnvelope } from "../../../shared/api-envelope.js";
import {
  DOC_INTEL_LIMITS,
  isSupportedDocIntelLanguage,
  validateDocUpload,
  type DocIntelProviderId,
} from "../../../shared/doc-intel.js";
import type { AppEnv } from "../../env.js";
import {
  jsonResponse,
  readBoundedBytes,
  requireCsrf,
  requireSession,
  setDebugInfo,
  type AppContext,
  type AppVariables,
} from "../../http-utils.js";
import { pollAzureDocJob, submitAzureDocJob } from "../../providers/doc-intel/azure.js";
import {
  DEFAULT_SARVAM_DOC_AI_BASE_URL,
  pollSarvamDocJob,
  submitSarvamDocJob,
} from "../../providers/doc-intel/sarvam.js";
import { assertSafeHttpsUrl } from "../../security.js";
import { resolveAiCredentials } from "./ai-credentials.js";
import {
  acquireHostedCreditReservation,
  checkHostedCreditPolicy,
  estimateDocIntelInr,
  releaseHostedCreditReservation,
  settleHostedCreditReservation,
  type HostedCreditReservation,
} from "./hosted-credits.js";

const SAFE_JOB_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const DOC_INTEL_JOB_TTL_MS = 2 * 60 * 60 * 1000;
const AZURE_CREDENTIAL_SOURCE = "azure_byok";

async function recordDocIntelJobOwnership(
  db: D1Database,
  params: {
    readonly jobId: string;
    readonly provider: DocIntelProviderId;
    readonly userId: string;
    readonly credentialSource: string;
    readonly nowMs: number;
  },
): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO doc_intel_jobs (job_id, provider, user_id, credential_source, created_at, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(provider, job_id) DO UPDATE SET
         user_id = excluded.user_id,
         credential_source = excluded.credential_source,
         created_at = excluded.created_at,
         expires_at = excluded.expires_at
       WHERE doc_intel_jobs.expires_at <= excluded.created_at
          OR doc_intel_jobs.user_id = excluded.user_id`,
    )
    .bind(
      params.jobId,
      params.provider,
      params.userId,
      params.credentialSource,
      params.nowMs,
      params.nowMs + DOC_INTEL_JOB_TTL_MS,
    )
    .run();
  return (result.meta.changes ?? 0) === 1;
}

async function readUserPreferredDocProvider(
  db: D1Database,
  userId: string,
): Promise<DocIntelProviderId> {
  const row = await db
    .prepare(`SELECT doc_intel_provider FROM user_preferences WHERE user_id = ?1`)
    .bind(userId)
    .first<{ doc_intel_provider: string }>();
  return row?.doc_intel_provider === "azure" ? "azure" : "sarvam";
}

function parseProviderParam(
  raw: string | undefined,
  fallback: DocIntelProviderId,
): DocIntelProviderId | null {
  if (raw === undefined || raw.length === 0) return fallback;
  if (raw === "azure") return "azure";
  if (raw === "sarvam") return "sarvam";
  return null;
}

function recordDocIntelUpstreamDebug(
  c: AppContext,
  stage: "doc_intel_submit" | "doc_intel_poll",
  provider: DocIntelProviderId,
  err: unknown,
): void {
  const errName = err instanceof Error ? err.name : "UnknownError";
  const statusMatch = err instanceof Error ? /\bstatus\s+(\d{3})\b/i.exec(err.message) : null;
  setDebugInfo(c, {
    stage,
    provider,
    errorName: errName,
    ...(statusMatch?.[1] !== undefined ? { upstreamStatus: Number(statusMatch[1]) } : {}),
  });
}

function readAzureSessionHeaders(c: AppContext):
  | { readonly ok: true; readonly endpoint: string; readonly apiKey: string }
  | { readonly ok: false; readonly response: Response } {
  const requestId = c.get("requestId");
  const endpoint = (c.req.header("X-Azure-Doc-Endpoint") ?? "").trim();
  const apiKey = (c.req.header("X-Azure-Doc-Key") ?? "").trim();
  if (endpoint.length === 0 || apiKey.length < 8) {
    return {
      ok: false,
      response: jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "AZURE_CONFIG_REQUIRED",
          message: "Configure your session Azure Document Intelligence endpoint and API key in Settings.",
          retryable: false,
        }),
      ),
    };
  }
  try {
    assertSafeHttpsUrl(endpoint);
  } catch {
    return {
      ok: false,
      response: jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "UNSAFE_ENDPOINT_URL",
          message: "Azure Document Intelligence endpoint must be a valid HTTPS URL on port 443.",
          retryable: false,
        }),
      ),
    };
  }
  return { ok: true, endpoint, apiKey };
}

/**
 * Registers authenticated Document Intelligence upload/poll routes:
 * - POST /api/doc-intel/jobs (transient multipart upload, 100 MB Worker body cap, magic-byte check)
 * - GET /api/doc-intel/jobs/:jobId (single non-blocking status/result poll)
 *
 * TODO(security): Integrate external malware/AV scanning and PDF CDR sanitization
 * before forwarding if documents are ever persisted beyond transient pass-through.
 */
export function registerWorkspaceDocIntelRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: AppVariables }>,
): void {
  app.post("/api/doc-intel/jobs", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }

    const boundedBody = await readBoundedBytes(c, DOC_INTEL_LIMITS.maxMultipartPayloadBytes);
    if (!boundedBody.ok) {
      return boundedBody.response;
    }

    const contentType = c.req.header("Content-Type") ?? "";
    let formData: FormData;
    try {
      const boundedResponse =
        contentType.length > 0
          ? new Response(boundedBody.bytes, { headers: { "Content-Type": contentType } })
          : new Response(boundedBody.bytes);
      formData = await boundedResponse.formData();
    } catch {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_MULTIPART",
          message: "Expected a valid multipart/form-data upload.",
          retryable: false,
        }),
      );
    }

    const files = formData.getAll("file").filter((entry): entry is File => entry instanceof File);
    if (files.length !== DOC_INTEL_LIMITS.maxFilesPerRequest) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: files.length === 0 ? "FILE_REQUIRED" : "TOO_MANY_FILES",
          message: "Upload exactly one PDF, PNG, or JPEG file per extraction job.",
          retryable: false,
        }),
      );
    }

    const file = files[0];
    if (file === undefined) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "FILE_REQUIRED",
          message: "A document file is required.",
          retryable: false,
        }),
      );
    }

    const preferredProvider = await readUserPreferredDocProvider(auth.db, auth.session.userId);
    const rawProvider = formData.get("provider");
    if (rawProvider !== null && typeof rawProvider !== "string") {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_PROVIDER",
          message: "Document extraction provider must be 'sarvam' or 'azure'.",
          retryable: false,
        }),
      );
    }
    const provider = parseProviderParam(
      typeof rawProvider === "string" ? rawProvider.trim().toLowerCase() : undefined,
      preferredProvider,
    );
    if (provider === null) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_PROVIDER",
          message: "Document extraction provider must be 'sarvam' or 'azure'.",
          retryable: false,
        }),
      );
    }

    const rawLanguage = formData.get("language");
    const language =
      typeof rawLanguage === "string" && rawLanguage.trim().length > 0
        ? rawLanguage.trim()
        : "en-IN";
    if (!isSupportedDocIntelLanguage(language)) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_LANGUAGE",
          message: "Unsupported BCP-47 document language code.",
          retryable: false,
        }),
      );
    }

    const headerBuffer = await file.slice(0, 8).arrayBuffer();
    const validation = validateDocUpload({
      filename: file.name,
      declaredMime: file.type,
      sizeBytes: file.size,
      headerBytes: new Uint8Array(headerBuffer),
      provider,
    });
    if (!validation.ok) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: validation.status,
          responseCode: validation.code,
          message: validation.message,
          retryable: false,
        }),
      );
    }

    const safeFilename = `doc-${crypto.randomUUID()}.${validation.extension}`;

    let reservation: HostedCreditReservation | null = null;
    try {
      if (provider === "azure") {
        const azureHeaders = readAzureSessionHeaders(c);
        if (!azureHeaders.ok) {
          return azureHeaders.response;
        }
        const result = await submitAzureDocJob(
          { endpoint: azureHeaders.endpoint, apiKey: azureHeaders.apiKey },
          { file, safeFilename, mimeType: validation.mime, language },
        );
        const recorded = await recordDocIntelJobOwnership(auth.db, {
          jobId: result.jobId,
          provider: result.provider,
          userId: auth.session.userId,
          credentialSource: AZURE_CREDENTIAL_SOURCE,
          nowMs: Date.now(),
        });
        if (!recorded) {
          return jsonResponse<null>(
            requestId,
            errorEnvelope({
              requestId,
              statusCode: 409,
              responseCode: "JOB_OWNERSHIP_CONFLICT",
              message: "Document job identifier collision detected.",
              retryable: true,
            }),
          );
        }
        return jsonResponse(
          requestId,
          okEnvelope({
            requestId,
            statusCode: 202,
            data: {
              provider: result.provider,
              jobId: result.jobId,
              language,
              status: result.status,
              fileSizeBytes: file.size,
              maxExtractedChars: DOC_INTEL_LIMITS.maxExtractedChars,
            },
            message: "Document submitted to Azure Document Intelligence.",
          }),
        );
      }

      const now = Date.now();
      const sessionKey = c.req.header("X-Sarvam-Key") ?? null;
      const creds = await resolveAiCredentials(
        auth.db,
        c.env,
        auth.session.userId,
        sessionKey,
        now,
      );
      if (creds === null) {
        return jsonResponse<null>(
          requestId,
          errorEnvelope({
            requestId,
            statusCode: 503,
            responseCode: "AI_PROVIDER_UNCONFIGURED",
            message: "No hosted or BYOK Sarvam API key is configured for Document AI.",
            retryable: false,
          }),
        );
      }

      if (creds.source === "hosted") {
        const estimatedInr = estimateDocIntelInr(file.size);
        const reserveRes = await acquireHostedCreditReservation(auth.db, {
          requestId,
          userId: auth.session.userId,
          estimatedInr,
          nowMs: now,
        });
        if (!reserveRes.ok) {
          return reserveRes.response;
        }
        reservation = reserveRes.reservation;
      }

      const result = await submitSarvamDocJob(
        {
          baseUrl: c.env.DOC_AI_BASE_URL ?? DEFAULT_SARVAM_DOC_AI_BASE_URL,
          apiKey: creds.apiKey,
        },
        { file, safeFilename, mimeType: validation.mime, language },
      );

      const recorded = await recordDocIntelJobOwnership(auth.db, {
        jobId: result.jobId,
        provider: result.provider,
        userId: auth.session.userId,
        credentialSource: creds.source,
        nowMs: Date.now(),
      });
      if (!recorded) {
        if (reservation !== null) {
          try {
            await releaseHostedCreditReservation(auth.db, reservation, Date.now());
          } catch {
            // Best-effort release; cron also reclaims stale reservations after TTL.
          }
        }
        return jsonResponse<null>(
          requestId,
          errorEnvelope({
            requestId,
            statusCode: 409,
            responseCode: "JOB_OWNERSHIP_CONFLICT",
            message: "Document job identifier collision detected.",
            retryable: true,
          }),
        );
      }

      if (reservation !== null) {
        await settleHostedCreditReservation(auth.db, reservation, reservation.estimatedInr, Date.now());
      }

      return jsonResponse(
        requestId,
        okEnvelope({
          requestId,
          statusCode: 202,
          data: {
            provider: result.provider,
            jobId: result.jobId,
            language,
            status: result.status,
            fileSizeBytes: file.size,
            maxExtractedChars: DOC_INTEL_LIMITS.maxExtractedChars,
          },
          message: "Document submitted to Sarvam Document AI.",
        }),
      );
    } catch (err: unknown) {
      if (reservation !== null) {
        try {
          await releaseHostedCreditReservation(auth.db, reservation, Date.now());
        } catch {
          // Best-effort release; cron also reclaims stale reservations after TTL.
        }
      }
      recordDocIntelUpstreamDebug(c, "doc_intel_submit", provider, err);
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 502,
          responseCode: "DOC_INTEL_UPSTREAM_FAILED",
          message: "Document extraction provider could not accept this upload.",
          retryable: true,
        }),
      );
    }
  });

  app.get("/api/doc-intel/jobs/:jobId", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }

    const jobId = c.req.param("jobId") ?? "";
    if (!SAFE_JOB_ID_RE.test(jobId)) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_JOB_ID",
          message: "Invalid document job identifier.",
          retryable: false,
        }),
      );
    }

    const preferredProvider = await readUserPreferredDocProvider(auth.db, auth.session.userId);
    const provider = parseProviderParam(
      c.req.query("provider")?.trim().toLowerCase(),
      preferredProvider,
    );
    if (provider === null) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_PROVIDER",
          message: "Document extraction provider must be 'sarvam' or 'azure'.",
          retryable: false,
        }),
      );
    }

    const now = Date.now();
    const ownedJob = await auth.db
      .prepare(
        `SELECT credential_source
         FROM doc_intel_jobs
         WHERE provider = ?1 AND job_id = ?2 AND user_id = ?3 AND expires_at > ?4`,
      )
      .bind(provider, jobId, auth.session.userId, now)
      .first<{ credential_source: string }>();

    if (ownedJob === null) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 404,
          responseCode: "JOB_NOT_FOUND",
          message: "Document extraction job was not found or has expired.",
          retryable: false,
        }),
      );
    }

    try {
      if (provider === "azure") {
        if (ownedJob.credential_source !== AZURE_CREDENTIAL_SOURCE) {
          return jsonResponse<null>(
            requestId,
            errorEnvelope({
              requestId,
              statusCode: 404,
              responseCode: "JOB_NOT_FOUND",
              message: "Document extraction job was not found or has expired.",
              retryable: false,
            }),
          );
        }
        const azureHeaders = readAzureSessionHeaders(c);
        if (!azureHeaders.ok) {
          return azureHeaders.response;
        }
        const poll = await pollAzureDocJob(
          { endpoint: azureHeaders.endpoint, apiKey: azureHeaders.apiKey },
          jobId,
        );
        return jsonResponse(
          requestId,
          okEnvelope({
            requestId,
            data: poll,
            message: `Document job status: ${poll.status}.`,
          }),
        );
      }

      const sessionKey = c.req.header("X-Sarvam-Key") ?? null;
      const creds = await resolveAiCredentials(
        auth.db,
        c.env,
        auth.session.userId,
        sessionKey,
        now,
      );
      if (creds === null) {
        return jsonResponse<null>(
          requestId,
          errorEnvelope({
            requestId,
            statusCode: 503,
            responseCode: "AI_PROVIDER_UNCONFIGURED",
            message: "No hosted or BYOK Sarvam API key is configured for Document AI.",
            retryable: false,
          }),
        );
      }

      if (creds.source !== ownedJob.credential_source) {
        return jsonResponse<null>(
          requestId,
          errorEnvelope({
            requestId,
            statusCode: 404,
            responseCode: "JOB_NOT_FOUND",
            message: "Document extraction job was not found or has expired.",
            retryable: false,
          }),
        );
      }

      if (creds.source === "hosted") {
        const policyRes = await checkHostedCreditPolicy(auth.db, requestId, now);
        if (!policyRes.ok) {
          return policyRes.response;
        }
      }

      const poll = await pollSarvamDocJob(
        {
          baseUrl: c.env.DOC_AI_BASE_URL ?? DEFAULT_SARVAM_DOC_AI_BASE_URL,
          apiKey: creds.apiKey,
        },
        jobId,
      );
      return jsonResponse(
        requestId,
        okEnvelope({
          requestId,
          data: poll,
          message: `Document job status: ${poll.status}.`,
        }),
      );
    } catch (err: unknown) {
      recordDocIntelUpstreamDebug(c, "doc_intel_poll", provider, err);
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 502,
          responseCode: "DOC_INTEL_UPSTREAM_FAILED",
          message: "Could not check document extraction status.",
          retryable: true,
        }),
      );
    }
  });
}
