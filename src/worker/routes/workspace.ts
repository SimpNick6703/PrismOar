import type { Hono } from "hono";
import type { AppEnv } from "../env.js";
import type { AppVariables } from "../http-utils.js";
import { registerWorkspaceAccountRoutes } from "./workspace/account.js";
import { registerWorkspaceDocIntelRoutes } from "./workspace/doc-intel.js";
import {
  clearHostedModelsCache,
  clearModelsCatalogCache,
} from "./workspace/models-cache.js";
import { registerWorkspaceGitExportRoutes } from "./workspace/git-export.js";
import { registerWorkspaceModelRoutes } from "./workspace/models.js";
import { registerWorkspaceSarvamSettingsRoutes } from "./workspace/sarvam-settings.js";
import {
  buildChunkedMessageInsertStatements,
  registerWorkspaceThreadImportRoute,
  type NormalizedImportMessage,
} from "./workspace/thread-import.js";
import { registerWorkspaceThreadRoutes } from "./workspace/threads.js";
import { registerWorkspaceTtsRoute } from "./workspace/tts.js";
import { registerWorkspaceTurnRoutes } from "./workspace/turns.js";
import { registerWorkspaceUserOtlpRoutes } from "./workspace/user-otlp.js";

export {
  buildChunkedMessageInsertStatements,
  clearHostedModelsCache,
  clearModelsCatalogCache,
  type NormalizedImportMessage,
};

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
  registerWorkspaceThreadImportRoute(app);
  registerWorkspaceTtsRoute(app);
  registerWorkspaceDocIntelRoutes(app);
  registerWorkspaceAccountRoutes(app);
  registerWorkspaceSarvamSettingsRoutes(app);
  registerWorkspaceUserOtlpRoutes(app);
}
