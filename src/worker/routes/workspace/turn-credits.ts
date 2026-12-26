import { errorEnvelope, type ApiEnvelope } from "../../../shared/api-envelope.js";
import { evaluateCreditPolicy } from "../../credits.js";
import { fetchModels, filterChatModels } from "../../providers/ai/openai-compat.js";
import { parseCreditPolicyRows, type AppSettingRow } from "../../settings-store.js";
import {
  getCachedHostedModelIds,
  parseHostedAllowedModelsRows,
  setCachedHostedModelIds,
  type ResolvedAiCreds,
} from "./ai-credentials.js";

export function computeActualInr(totalTokens: number): number {
  const safeTokens = Number.isFinite(totalTokens) && totalTokens > 0 ? totalTokens : 0;
  return Math.max(0.01, Number(((safeTokens / 1000) * 0.05).toFixed(4)));
}

/**
 * Enforces the hosted model allowlist (configured D1 allowlist or cached upstream serverless chat models).
 */
export async function checkHostedModelAllowed(
  requestId: string,
  creds: ResolvedAiCreds,
  selectedModel: string,
  policyRows: ReadonlyArray<AppSettingRow>,
  now: number,
): Promise<ApiEnvelope<null> | null> {
  if (creds.source !== "hosted") {
    return null;
  }
  const configuredAllowlist = parseHostedAllowedModelsRows(policyRows);
  if (configuredAllowlist !== null) {
    if (!configuredAllowlist.includes(selectedModel)) {
      return errorEnvelope({
        requestId,
        statusCode: 403,
        responseCode: "MODEL_NOT_ALLOWED",
        message: "Selected model is not allowed for hosted credits.",
        retryable: false,
      });
    }
    return null;
  }
  if (selectedModel === creds.preferredModel) {
    return null;
  }
  let allowedModelIds = getCachedHostedModelIds(creds.baseUrl, now);
  if (allowedModelIds === null) {
    try {
      const allModels = await fetchModels({ baseUrl: creds.baseUrl, apiKey: creds.apiKey });
      const allowedModels = filterChatModels(allModels, false);
      allowedModelIds = setCachedHostedModelIds(
        creds.baseUrl,
        allowedModels.map((model) => model.id),
        now,
      );
    } catch {
      return errorEnvelope({
        requestId,
        statusCode: 502,
        responseCode: "MODELS_UPSTREAM_FAILED",
        message: "Could not verify selected model against hosted allowlist.",
        retryable: true,
      });
    }
  }
  if (!allowedModelIds.has(selectedModel)) {
    return errorEnvelope({
      requestId,
      statusCode: 403,
      responseCode: "MODEL_NOT_ALLOWED",
      message: "Selected model is not allowed for hosted credits.",
      retryable: false,
    });
  }
  return null;
}

/**
 * Atomically reserves estimated hosted credits in D1 if policy permits.
 */
export async function reserveHostedCredits(
  db: D1Database,
  requestId: string,
  userId: string,
  usageDate: string,
  estimatedInr: number,
  policyRows: ReadonlyArray<AppSettingRow>,
  now: number,
): Promise<
  | { readonly ok: true; readonly reservationId: string }
  | { readonly ok: false; readonly envelope: ApiEnvelope<null> }
> {
  const policy = parseCreditPolicyRows(policyRows, now);
  const check = evaluateCreditPolicy(policy);
  if (!check.allowed) {
    return {
      ok: false,
      envelope: errorEnvelope({
        requestId,
        statusCode: 402,
        responseCode: check.responseCode ?? "HOSTED_CREDITS_DISABLED",
        message: "Hosted credits unavailable.",
        retryable: false,
      }),
    };
  }
  const reserveBatchResults = await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO credit_balances (user_id, usage_date, spent_inr, reserved_inr, updated_at)
         VALUES (?1, ?2, 0, 0, ?3)`,
      )
      .bind(userId, usageDate, now),
    db
      .prepare(
        `UPDATE credit_balances
         SET reserved_inr = ROUND(reserved_inr + ?1, 4), updated_at = ?2
         WHERE user_id = ?3
           AND usage_date = ?4
           AND ROUND(spent_inr + reserved_inr + ?1, 4) <= ROUND(?5, 4)`,
      )
      .bind(estimatedInr, now, userId, usageDate, policy.dailyLimitInr),
  ]);
  const reserveUpdate = reserveBatchResults.at(-1);
  if ((reserveUpdate?.meta.changes ?? 0) !== 1) {
    return {
      ok: false,
      envelope: errorEnvelope({
        requestId,
        statusCode: 429,
        responseCode: "DAILY_CREDIT_LIMIT_REACHED",
        message: "Daily hosted credit limit reached.",
        retryable: false,
      }),
    };
  }
  return { ok: true, reservationId: `res_${crypto.randomUUID()}` };
}

/**
 * Builds the atomic D1 statements to settle a hosted credit reservation.
 */
export function buildSettleReservationStatements(
  db: D1Database,
  params: {
    readonly userId: string;
    readonly usageDate: string;
    readonly reservationId: string;
    readonly estimatedInr: number;
    readonly actualInr: number;
    readonly nowMs: number;
  },
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `UPDATE credit_balances
         SET reserved_inr = ROUND(MAX(0, reserved_inr - ?1), 4),
             spent_inr = ROUND(spent_inr + ?2, 4),
             updated_at = ?3
         WHERE user_id = ?4
           AND usage_date = ?5
           AND EXISTS (
             SELECT 1 FROM credit_reservations
             WHERE id = ?6 AND status = 'reserved'
           )`,
      )
      .bind(
        params.estimatedInr,
        params.actualInr,
        params.nowMs,
        params.userId,
        params.usageDate,
        params.reservationId,
      ),
    db
      .prepare(
        `UPDATE credit_reservations
         SET status = 'settled', actual_inr = ?1
         WHERE id = ?2 AND status = 'reserved'`,
      )
      .bind(params.actualInr, params.reservationId),
  ];
}

/**
 * Settles incurred auxiliary token cost or releases a hosted credit reservation on turn failure.
 */
export async function settleOrReleaseOnTurnFailure(
  db: D1Database,
  params: {
    readonly userId: string;
    readonly usageDate: string;
    readonly reservationId: string;
    readonly estimatedInr: number;
    readonly auxiliaryTokensUsed: number;
  },
): Promise<void> {
  const errNow = Date.now();
  if (params.auxiliaryTokensUsed > 0) {
    const incurredInr = computeActualInr(params.auxiliaryTokensUsed);
    await db.batch(
      buildSettleReservationStatements(db, {
        userId: params.userId,
        usageDate: params.usageDate,
        reservationId: params.reservationId,
        estimatedInr: params.estimatedInr,
        actualInr: incurredInr,
        nowMs: errNow,
      }),
    );
    return;
  }
  await db.batch([
    db
      .prepare(
        `UPDATE credit_balances
         SET reserved_inr = ROUND(MAX(0, reserved_inr - ?1), 4),
             updated_at = ?2
         WHERE user_id = ?3
           AND usage_date = ?4
           AND EXISTS (
             SELECT 1 FROM credit_reservations
             WHERE id = ?5 AND status = 'reserved'
           )`,
      )
      .bind(params.estimatedInr, errNow, params.userId, params.usageDate, params.reservationId),
    db
      .prepare(
        `UPDATE credit_reservations
         SET status = 'released'
         WHERE id = ?1 AND status = 'reserved'`,
      )
      .bind(params.reservationId),
  ]);
}
