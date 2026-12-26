import type { Hono } from "hono";
import { errorEnvelope, okEnvelope } from "../../../shared/api-envelope.js";
import type { AppEnv } from "../../env.js";
import {
  jsonResponse,
  requireSession,
  type AppContext,
  type AppVariables,
} from "../../http-utils.js";
import { fetchModels, filterChatModels } from "../../providers/ai/openai-compat.js";
import { resolveAiCredentials } from "./ai-credentials.js";

/**
 * Registers authenticated AI model discovery routes.
 */
export function registerWorkspaceModelRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: AppVariables }>,
): void {
  app.get("/api/models", async (c: AppContext) => {
    const requestId = c.get("requestId");
    const auth = await requireSession(c);
    if (!auth.ok) {
      return auth.response;
    }
    const sessionKey = c.req.header("X-Sarvam-Key") ?? null;
    const creds = await resolveAiCredentials(auth.db, c.env, auth.session.userId, sessionKey, Date.now());
    if (creds === null) {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 503,
          responseCode: "AI_PROVIDER_UNCONFIGURED",
          message: "No hosted or BYOK API key is configured.",
          retryable: false,
        }),
      );
    }
    try {
      const includeProvisioned = c.req.query("includeProvisioned") === "true";
      const allModels = await fetchModels({ baseUrl: creds.baseUrl, apiKey: creds.apiKey });
      const models = filterChatModels(allModels, includeProvisioned);
      return jsonResponse(
        requestId,
        okEnvelope({
          requestId,
          data: { source: creds.source, models },
          message: "Models loaded.",
        }),
      );
    } catch {
      return jsonResponse<null>(
        requestId,
        errorEnvelope({
          requestId,
          statusCode: 502,
          responseCode: "MODELS_UPSTREAM_FAILED",
          message: "Failed to load models from upstream provider.",
          retryable: true,
        }),
      );
    }
  });
}
