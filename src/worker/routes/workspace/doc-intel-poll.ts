import { errorEnvelope, okEnvelope } from "../../../shared/api-envelope.js";
import { isValidDocIntelJobId } from "../../../shared/doc-intel.js";
import { jsonResponse, requireSession, type AppContext } from "../../http-utils.js";
import { pollAzureDocJob } from "../../providers/doc-intel/azure.js";
import {
  DEFAULT_SARVAM_DOC_AI_BASE_URL,
  pollSarvamDocJob,
} from "../../providers/doc-intel/sarvam.js";
import { resolveAiCredentials } from "./ai-credentials.js";
import {
  AZURE_CREDENTIAL_SOURCE,
  parseProviderParam,
  readAzureSessionHeaders,
  readUserPreferredDocProvider,
  recordDocIntelUpstreamDebug,
} from "./doc-intel-helpers.js";
import { checkHostedCreditPolicy } from "./hosted-credits.js";

/**
 * Handles GET /api/doc-intel/jobs/:jobId single non-blocking status/result polls.
 */
export async function handlePollDocIntelJob(c: AppContext): Promise<Response> {
  const requestId = c.get("requestId");
  const auth = await requireSession(c);
  if (!auth.ok) {
    return auth.response;
  }

  const jobId = c.req.param("jobId") ?? "";
  if (!isValidDocIntelJobId(jobId)) {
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
}
