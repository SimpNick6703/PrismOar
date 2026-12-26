import type { Hono } from "hono";
import type { AppEnv } from "../env.js";
import type { AppVariables } from "../http-utils.js";
import { registerAdminAllowlistRoutes } from "./admin/admins.js";
import { registerAdminAuditDebugRoutes } from "./admin/audit-debug.js";
import { registerAdminObservabilityRoutes } from "./admin/observability.js";
import { registerAdminPromptRoutes } from "./admin/prompts.js";
import { registerAdminSettingsSecretRoutes } from "./admin/settings-secrets.js";

/**
 * Registers Admin Console API routes. Every route checks effectiveRole === "admin"
 * so "View As User" sessions genuinely receive 403 FORBIDDEN.
 */
export function registerAdminRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: AppVariables }>,
): void {
  registerAdminPromptRoutes(app);
  registerAdminSettingsSecretRoutes(app);
  registerAdminObservabilityRoutes(app);
  registerAdminAuditDebugRoutes(app);
  registerAdminAllowlistRoutes(app);
}
