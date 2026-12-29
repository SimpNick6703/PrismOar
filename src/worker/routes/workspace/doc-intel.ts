import type { Hono } from "hono";
import { errorEnvelope, okEnvelope } from "../../../shared/api-envelope.js";
import {
  DOC_INTEL_LIMITS,
  isSupportedDocIntelLanguage,
  validateDocUpload,
  type DocIntelProviderId,
} from "../../../shared/doc-intel.js";
import type { CreditPolicy } from "../../credits.js";
import { readBatchRows } from "../../d1-rows.js";
import type { AppEnv } from "../../env.js";
import {
  jsonResponse,
  readBoundedFormData,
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
import { parseCreditPolicyRows } from "../../settings-store.js";
import {
  buildSavedByokStatement,
  normalizeSessionApiKey,
  parseAppSettingRow,
  parseSavedByokRow,
  resolveAiCredentialsFromSavedRow,
  type ResolvedAiCreds,
  type SavedByokRow,
} from "./ai-credentials.js";
import {
  AZURE_CREDENTIAL_SOURCE,
  buildUserPreferredDocProviderStatement,
  parseExplicitProviderParam,
  parseUserPreferredDocProviderRow,
  readAzureSessionHeaders,
  recordDocIntelJobOwnership,
  recordDocIntelUpstreamDebug,
  resolvePreferredDocProvider,
} from "./doc-intel-helpers.js";
import { handlePollDocIntelJob } from "./doc-intel-poll.js";
import {
  acquireHostedCreditReservation,
  buildCreditPolicyStatement,
  estimateDocIntelInr,
  evaluateHostedCreditPolicy,
  releaseHostedCreditReservation,
  runHostedPreflight,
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

    const boundedForm = await readBoundedFormData(c, DOC_INTEL_LIMITS.maxMultipartPayloadBytes);
    if (!boundedForm.ok) {
      return boundedForm.response;
    }
    const { formData } = boundedForm;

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
    const parsedProvider = parseExplicitProviderParam(
      typeof rawProvider === "string" ? rawProvider : undefined,
    );
    if (!parsedProvider.ok) {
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

    const now = Date.now();
    const rawSessionKey = c.req.header("X-Sarvam-Key") ?? null;
    const normalizedSessionKey = normalizeSessionApiKey(rawSessionKey);
    let provider: DocIntelProviderId;
    let preFetchedByok: SavedByokRow | null = null;
    let preFetchedPolicy: CreditPolicy | null = null;
    let hasPreFetchedAuth = false;

    if (parsedProvider.provider !== null) {
      provider = parsedProvider.provider;
    } else {
      const hasSessionKey = normalizedSessionKey !== null;
      const hasEncryptionKey =
        c.env.CREDENTIAL_ENCRYPTION_KEY !== undefined &&
        c.env.CREDENTIAL_ENCRYPTION_KEY.length > 0;
      const hasHostedKey = c.env.SARVAM_API_KEY !== undefined && c.env.SARVAM_API_KEY.length > 0;

      const batchStmts: D1PreparedStatement[] = [
        buildUserPreferredDocProviderStatement(auth.db, auth.session.userId),
      ];
      let byokBatchIndex = -1;
      let policyBatchIndex = -1;

      if (!hasSessionKey) {
        if (hasEncryptionKey) {
          byokBatchIndex = batchStmts.length;
          batchStmts.push(buildSavedByokStatement(auth.db, auth.session.userId, now));
        }
        if (hasHostedKey) {
          policyBatchIndex = batchStmts.length;
          batchStmts.push(buildCreditPolicyStatement(auth.db));
        }
      }

      const batchResults = await auth.db.batch(batchStmts);
      const prefRow = readBatchRows(batchResults[0], parseUserPreferredDocProviderRow)[0];
      provider = resolvePreferredDocProvider(prefRow);
      preFetchedByok =
        byokBatchIndex >= 0
          ? (readBatchRows(batchResults[byokBatchIndex], parseSavedByokRow)[0] ?? null)
          : null;
      if (policyBatchIndex >= 0) {
        const policyRows = readBatchRows(batchResults[policyBatchIndex], parseAppSettingRow);
        preFetchedPolicy = parseCreditPolicyRows(policyRows, now);
      }
      hasPreFetchedAuth = true;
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

      let creds: ResolvedAiCreds;
      let policy: CreditPolicy | null = null;
      if (hasPreFetchedAuth) {
        const resolved = await resolveAiCredentialsFromSavedRow(
          c.env,
          auth.session.userId,
          normalizedSessionKey,
          preFetchedByok,
        );
        if (resolved === null) {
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
        creds = resolved;
        if (creds.source === "hosted") {
          const evaluated = evaluateHostedCreditPolicy(
            preFetchedPolicy ?? parseCreditPolicyRows([], now),
            requestId,
          );
          if (!evaluated.ok) {
            return evaluated.response;
          }
          policy = evaluated.policy;
        }
      } else {
        const preflight = await runHostedPreflight(auth.db, c.env, {
          requestId,
          userId: auth.session.userId,
          sessionApiKey: rawSessionKey,
          nowMs: now,
          unconfiguredMessage: "No hosted or BYOK Sarvam API key is configured for Document AI.",
        });
        if (!preflight.ok) {
          return preflight.response;
        }
        creds = preflight.creds;
        policy = preflight.policy;
      }

      if (creds.source === "hosted") {
        const estimatedInr = estimateDocIntelInr(file.size);
        const reserveRes = await acquireHostedCreditReservation(auth.db, {
          requestId,
          userId: auth.session.userId,
          estimatedInr,
          nowMs: now,
          ...(policy !== null ? { policy } : {}),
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
      const errMsg = err instanceof Error ? err.message : "";
      const isPageLimitError =
        /status\s+(?:400|422)\b/i.test(errMsg) && /page/i.test(errMsg);
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: isPageLimitError ? 400 : 502,
          responseCode: isPageLimitError ? "PAGE_LIMIT_EXCEEDED" : "DOC_INTEL_UPSTREAM_FAILED",
          message: isPageLimitError
            ? "Sarvam Document AI Parse supports up to 20 pages per request. Trim the PDF to 20 pages or fewer and retry."
            : "Document extraction provider could not accept this upload.",
          retryable: !isPageLimitError,
        }),
      );
    }
  });

  app.get("/api/doc-intel/jobs/:jobId", handlePollDocIntelJob);
}
