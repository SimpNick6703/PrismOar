import type { Hono } from "hono";
import { errorEnvelope, okEnvelope } from "../../../shared/api-envelope.js";
import {
  DOC_INTEL_LIMITS,
  isSupportedDocIntelLanguage,
  validateDocUpload,
} from "../../../shared/doc-intel.js";
import type { AppEnv } from "../../env.js";
import {
  jsonResponse,
  readBoundedBytes,
  requireCsrf,
  requireSession,
  type AppContext,
  type AppVariables,
} from "../../http-utils.js";
import { submitAzureDocJob } from "../../providers/doc-intel/azure.js";
import {
  DEFAULT_SARVAM_DOC_AI_BASE_URL,
  submitSarvamDocJob,
} from "../../providers/doc-intel/sarvam.js";
import { resolveAiCredentials } from "./ai-credentials.js";
import {
  AZURE_CREDENTIAL_SOURCE,
  parseProviderParam,
  readAzureSessionHeaders,
  readUserPreferredDocProvider,
  recordDocIntelJobOwnership,
  recordDocIntelUpstreamDebug,
} from "./doc-intel-helpers.js";
import { handlePollDocIntelJob } from "./doc-intel-poll.js";
import {
  acquireHostedCreditReservation,
  estimateDocIntelInr,
  releaseHostedCreditReservation,
  settleHostedCreditReservation,
  type HostedCreditReservation,
} from "./hosted-credits.js";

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
        try {
          await settleHostedCreditReservation(
            auth.db,
            reservation,
            reservation.estimatedInr,
            Date.now(),
          );
        } catch (settleErr: unknown) {
          // Job ownership is already recorded; do not refund or fail the 202 response.
          recordDocIntelUpstreamDebug(c, "doc_intel_credit_settle", provider, settleErr);
        }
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

  app.get("/api/doc-intel/jobs/:jobId", handlePollDocIntelJob);
}
