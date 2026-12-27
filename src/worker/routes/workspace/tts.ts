import type { Hono } from "hono";
import { errorEnvelope } from "../../../shared/api-envelope.js";
import { isSupportedTtsLanguage } from "../../../shared/doc-intel.js";
import { asTrimmedString, parseRecord } from "../../../shared/runtime-guards.js";
import type { AppEnv } from "../../env.js";
import {
  jsonResponse,
  readBoundedJson,
  requireCsrf,
  requireSession,
  setDebugInfo,
  type AppContext,
  type AppVariables,
} from "../../http-utils.js";
import { DEFAULT_TTS_BASE_URL, synthesizeSpeech } from "../../providers/ai/bulbul.js";
import { resolveAiCredentials } from "./ai-credentials.js";
import {
  acquireHostedCreditReservation,
  estimateTtsInr,
  releaseHostedCreditReservation,
  settleHostedCreditReservation,
  type HostedCreditReservation,
} from "./hosted-credits.js";

const MAX_TTS_BODY_BYTES = 16 * 1024;
const MAX_TTS_TEXT_CHARS = 2_000;
const MIN_TTS_PACE = 0.5;
const MAX_TTS_PACE = 2.0;
const SAFE_OPT_RE = /^[A-Za-z0-9._:-]{1,64}$/;

/**
 * Registers the authenticated, CSRF-protected POST /api/tts route backed by Bulbul TTS.
 */
export function registerWorkspaceTtsRoute(
  app: Hono<{ Bindings: AppEnv; Variables: AppVariables }>,
): void {
  app.post("/api/tts", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const csrfErr = await requireCsrf(c, auth.session);
    if (csrfErr !== null) {
      return csrfErr;
    }
    const parsed = await readBoundedJson(c, MAX_TTS_BODY_BYTES);
    if (!parsed.ok) {
      return parsed.response;
    }
    const body = parseRecord(parsed.data);
    const text = asTrimmedString(body?.["text"]);
    if (text.length === 0 || text.length > MAX_TTS_TEXT_CHARS) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 400,
          responseCode: "INVALID_TTS_TEXT",
          message: `TTS text must be between 1 and ${MAX_TTS_TEXT_CHARS} characters.`,
          retryable: false,
        }),
      );
    }

    const rawVoice = body?.["voice"];
    let voice: string | undefined;
    if (rawVoice !== undefined) {
      const trimmedVoice = typeof rawVoice === "string" ? rawVoice.trim() : "";
      if (trimmedVoice.length === 0 || !SAFE_OPT_RE.test(trimmedVoice)) {
        return jsonResponse<null>(
          requestId,
          errorEnvelope({
            requestId,
            statusCode: 400,
            responseCode: "INVALID_TTS_VOICE",
            message: "Invalid TTS voice identifier.",
            retryable: false,
          }),
        );
      }
      voice = trimmedVoice;
    }

    const rawLanguage = body?.["language"];
    let language: string | undefined;
    if (rawLanguage !== undefined) {
      const trimmedLanguage = typeof rawLanguage === "string" ? rawLanguage.trim() : "";
      if (trimmedLanguage.length === 0 || !isSupportedTtsLanguage(trimmedLanguage)) {
        return jsonResponse<null>(
          requestId,
          errorEnvelope({
            requestId,
            statusCode: 400,
            responseCode: "INVALID_TTS_LANGUAGE",
            message: "Unsupported BCP-47 language code for speech synthesis.",
            retryable: false,
          }),
        );
      }
      language = trimmedLanguage;
    }

    const rawModel = body?.["model"];
    let model: string | undefined;
    if (rawModel !== undefined) {
      const trimmedModel = typeof rawModel === "string" ? rawModel.trim() : "";
      if (trimmedModel.length === 0 || !SAFE_OPT_RE.test(trimmedModel)) {
        return jsonResponse<null>(
          requestId,
          errorEnvelope({
            requestId,
            statusCode: 400,
            responseCode: "INVALID_TTS_MODEL",
            message: "Invalid TTS model identifier.",
            retryable: false,
          }),
        );
      }
      model = trimmedModel;
    }

    const rawPace = body?.["pace"];
    let pace: number | undefined;
    if (rawPace !== undefined) {
      if (
        typeof rawPace !== "number" ||
        !Number.isFinite(rawPace) ||
        rawPace < MIN_TTS_PACE ||
        rawPace > MAX_TTS_PACE
      ) {
        return jsonResponse<null>(
          requestId,
          errorEnvelope({
            requestId,
            statusCode: 400,
            responseCode: "INVALID_TTS_PACE",
            message: `TTS pace must be a finite number between ${MIN_TTS_PACE} and ${MAX_TTS_PACE}.`,
            retryable: false,
          }),
        );
      }
      pace = rawPace;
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
          message: "No hosted or BYOK API key is configured for speech synthesis.",
          retryable: false,
        }),
      );
    }

    let reservation: HostedCreditReservation | null = null;
    if (creds.source === "hosted") {
      const estimatedInr = estimateTtsInr(text.length);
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

    try {
      const ttsBaseUrl = (c.env.TTS_BASE_URL ?? DEFAULT_TTS_BASE_URL).trim() || DEFAULT_TTS_BASE_URL;
      const speech = await synthesizeSpeech(
        { baseUrl: ttsBaseUrl, apiKey: creds.apiKey },
        { text, voice, language, model, pace },
      );
      if (reservation !== null) {
        await settleHostedCreditReservation(auth.db, reservation, reservation.estimatedInr, Date.now());
      }
      return new Response(speech.bytes, {
        status: 200,
        headers: {
          "Content-Type": speech.contentType,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store",
        },
      });
    } catch (err: unknown) {
      if (reservation !== null) {
        try {
          await releaseHostedCreditReservation(auth.db, reservation, Date.now());
        } catch {
          // Best-effort release; cron also reclaims stale reservations after TTL.
        }
      }
      const errName = err instanceof Error ? err.name : "UnknownError";
      const statusMatch =
        err instanceof Error ? /\bstatus\s+(\d{3})\b/i.exec(err.message) : null;
      setDebugInfo(c, {
        stage: "tts_upstream",
        errorName: errName,
        ...(statusMatch?.[1] !== undefined ? { upstreamStatus: Number(statusMatch[1]) } : {}),
      });
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 502,
          responseCode: "TTS_UPSTREAM_FAILED",
          message: "Speech synthesis is temporarily unavailable.",
          retryable: true,
        }),
      );
    }
  });
}
