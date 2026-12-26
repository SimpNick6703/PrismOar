import type { Hono } from "hono";
import type { AppEnv } from "../env.js";
import type { AppVariables } from "../http-utils.js";
import { registerWorkspaceAccountRoutes } from "./workspace/account.js";
import { registerWorkspaceGitExportRoutes } from "./workspace/git-export.js";
import { registerWorkspaceModelRoutes } from "./workspace/models.js";
import { registerWorkspaceSarvamSettingsRoutes } from "./workspace/sarvam-settings.js";
import { registerWorkspaceThreadRoutes } from "./workspace/threads.js";
import { registerWorkspaceTurnRoutes } from "./workspace/turns.js";

/**
 * Registers authenticated user workspace routes on the Worker Hono app.
 */
export function registerWorkspaceRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: AppVariables }>,
): void {
  registerWorkspaceModelRoutes(app);
  registerWorkspaceThreadRoutes(app);
  registerWorkspaceTurnRoutes(app);
  registerWorkspaceGitExportRoutes(app);
  registerWorkspaceAccountRoutes(app);
  registerWorkspaceSarvamSettingsRoutes(app);
}
