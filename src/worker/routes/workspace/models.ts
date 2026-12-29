import type { Hono } from "hono";
import { errorEnvelope, okEnvelope } from "../../../shared/api-envelope.js";
import type { AppEnv } from "../../env.js";
import {
  jsonResponse,
  requireSession,
  type AppContext,
  type AppVariables,
} from "../../http-utils.js";
import { filterChatModels } from "../../providers/ai/openai-compat.js";
import { resolveAiCredentialsWithAllowlist } from "./ai-credentials.js";
import { fetchModelsCached, setCachedHostedModelIds } from "./models-cache.js";

/**
 * Registers the workspace /api/models discovery route.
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
    const now = Date.now();
    const { creds, hostedAllowedModels } = await resolveAiCredentialsWithAllowlist(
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
          message: "No hosted or BYOK API key is configured.",
          retryable: false,
        }),
      );
    }
    try {
      const includeProvisioned =
        creds.source !== "hosted" && c.req.query("includeProvisioned") === "true";
      const allModels = await fetchModelsCached(creds, now);
      let models = filterChatModels(allModels, includeProvisioned);
      if (creds.source === "hosted") {
        setCachedHostedModelIds(
          creds.baseUrl,
          models.map((model) => model.id),
          now,
        );
        if (hostedAllowedModels !== null) {
          const allowSet = new Set<string>(hostedAllowedModels);
          models = models.filter((model) => allowSet.has(model.id));
        }
      }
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
