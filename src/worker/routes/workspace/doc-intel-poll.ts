import { errorEnvelope, okEnvelope } from "../../../shared/api-envelope.js";
import { isValidDocIntelJobId } from "../../../shared/doc-intel.js";
import { parseRecord, parseString } from "../../../shared/runtime-guards.js";
import { readBatchRows } from "../../d1-rows.js";
import { jsonResponse, requireSession, type AppContext } from "../../http-utils.js";
import { ResponseSizeLimitError } from "../../outbound-fetch.js";
import { pollAzureDocJob } from "../../providers/doc-intel/azure.js";
import {
  DEFAULT_SARVAM_DOC_AI_BASE_URL,
  pollSarvamDocJob,
} from "../../providers/doc-intel/sarvam.js";
import { parseCreditPolicyRows } from "../../settings-store.js";
import {
  buildSavedByokStatement,
  normalizeSessionApiKey,
  parseAppSettingRow,
  parseSavedByokRow,
  resolveAiCredentialsFromSavedRow,
} from "./ai-credentials.js";
import {
  AZURE_CREDENTIAL_SOURCE,
  buildUserPreferredDocProviderStatement,
  parseExplicitProviderParam,
  parseUserPreferredDocProviderRow,
  readAzureSessionHeaders,
  recordDocIntelUpstreamDebug,
  resolvePreferredDocProvider,
} from "./doc-intel-helpers.js";
import { buildCreditPolicyStatement, evaluateHostedCreditPolicy } from "./hosted-credits.js";

interface DocIntelJobRow {
  readonly provider: string;
  readonly credential_source: string;
}

function parseDocIntelJobRow(value: unknown): DocIntelJobRow | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const provider = parseString(rec["provider"]);
  const credentialSource = parseString(rec["credential_source"]);
  if (provider === null || credentialSource === null) return null;
  return { provider, credential_source: credentialSource };
}

/**
 * Handles GET /api/doc-intel/jobs/:jobId single non-blocking status/result polls.
 * Combines all post-session read-only D1 lookups into a single db.batch() call.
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

  const parsedProvider = parseExplicitProviderParam(c.req.query("provider"));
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

  const explicitProvider = parsedProvider.provider;
  const now = Date.now();
  const sessionKey = normalizeSessionApiKey(c.req.header("X-Sarvam-Key"));
  const hasSessionKey = sessionKey !== null;
  const hasEncryptionKey =
    c.env.CREDENTIAL_ENCRYPTION_KEY !== undefined && c.env.CREDENTIAL_ENCRYPTION_KEY.length > 0;
  const hasHostedKey = c.env.SARVAM_API_KEY !== undefined && c.env.SARVAM_API_KEY.length > 0;

  const batchStmts: D1PreparedStatement[] = [];
  let prefBatchIndex = -1;
  let jobBatchIndex = -1;
  let byokBatchIndex = -1;
  let policyBatchIndex = -1;

  if (explicitProvider === null) {
    prefBatchIndex = batchStmts.length;
    batchStmts.push(buildUserPreferredDocProviderStatement(auth.db, auth.session.userId));
    jobBatchIndex = batchStmts.length;
    batchStmts.push(
      auth.db
        .prepare(
          `SELECT provider, credential_source
           FROM doc_intel_jobs
           WHERE provider IN ('sarvam', 'azure') AND job_id = ?1 AND user_id = ?2 AND expires_at > ?3
           LIMIT 2`,
        )
        .bind(jobId, auth.session.userId, now),
    );
  } else {
    jobBatchIndex = batchStmts.length;
    batchStmts.push(
      auth.db
        .prepare(
          `SELECT provider, credential_source
           FROM doc_intel_jobs
           WHERE provider = ?1 AND job_id = ?2 AND user_id = ?3 AND expires_at > ?4
           LIMIT 1`,
        )
        .bind(explicitProvider, jobId, auth.session.userId, now),
    );
  }

  if (explicitProvider !== "azure" && !hasSessionKey) {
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

  const provider =
    explicitProvider ??
    resolvePreferredDocProvider(
      readBatchRows(batchResults[prefBatchIndex], parseUserPreferredDocProviderRow)[0],
    );
  const jobRows = readBatchRows(batchResults[jobBatchIndex], parseDocIntelJobRow);
  const ownedJob = jobRows.find((row) => row.provider === provider) ?? null;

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

    const savedByokRow =
      byokBatchIndex >= 0
        ? (readBatchRows(batchResults[byokBatchIndex], parseSavedByokRow)[0] ?? null)
        : null;
    const creds = await resolveAiCredentialsFromSavedRow(
      c.env,
      auth.session.userId,
      sessionKey,
      savedByokRow,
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
      const policyRows =
        policyBatchIndex >= 0
          ? readBatchRows(batchResults[policyBatchIndex], parseAppSettingRow)
          : [];
      const policyRes = evaluateHostedCreditPolicy(parseCreditPolicyRows(policyRows, now), requestId);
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
    if (err instanceof ResponseSizeLimitError) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 502,
          responseCode: "DOC_INTEL_RESULT_TOO_LARGE",
          message:
            "Extracted document result exceeds the 2 MiB processing limit. Split the document into smaller files or fewer pages and try again.",
          retryable: false,
        }),
      );
    }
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
