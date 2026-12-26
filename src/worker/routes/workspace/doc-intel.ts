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
  requireCsrf,
  requireSession,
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

const SAFE_JOB_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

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
): DocIntelProviderId {
  if (raw === "azure") return "azure";
  if (raw === "sarvam") return "sarvam";
  return fallback;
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

    const declaredLength = Number(c.req.header("Content-Length") ?? "");
    if (Number.isFinite(declaredLength) && declaredLength > DOC_INTEL_LIMITS.maxWorkerPayloadBytes) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 413,
          responseCode: "PAYLOAD_TOO_LARGE",
          message: "Upload exceeds the 100 MB Cloudflare Workers request body limit.",
          retryable: false,
        }),
      );
    }

    let formData: FormData;
    try {
      formData = await c.req.raw.formData();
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
    const provider = parseProviderParam(
      typeof rawProvider === "string" ? rawProvider.trim().toLowerCase() : undefined,
      preferredProvider,
    );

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
    const fileBytes = new Uint8Array(await file.arrayBuffer());

    try {
      if (provider === "azure") {
        const azureHeaders = readAzureSessionHeaders(c);
        if (!azureHeaders.ok) {
          return azureHeaders.response;
        }
        const result = await submitAzureDocJob(
          { endpoint: azureHeaders.endpoint, apiKey: azureHeaders.apiKey },
          { fileBytes, safeFilename, mimeType: validation.mime, language },
        );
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

      const sessionKey = c.req.header("X-Sarvam-Key") ?? null;
      const creds = await resolveAiCredentials(
        auth.db,
        c.env,
        auth.session.userId,
        sessionKey,
        Date.now(),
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

      const result = await submitSarvamDocJob(
        {
          baseUrl: c.env.DOC_AI_BASE_URL ?? DEFAULT_SARVAM_DOC_AI_BASE_URL,
          apiKey: creds.apiKey,
        },
        { fileBytes, safeFilename, mimeType: validation.mime, language },
      );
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
    } catch {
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

    try {
      if (provider === "azure") {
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
        Date.now(),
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
    } catch {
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
