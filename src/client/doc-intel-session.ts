const AZURE_DOC_ENDPOINT_KEY = "prismoar.sessionAzureDocEndpoint";
const AZURE_DOC_KEY_KEY = "prismoar.sessionAzureDocKey";

export interface SessionAzureDocConfig {
  readonly endpoint: string;
  readonly apiKey: string;
}

/**
 * Reads optional per-tab sessionStorage credentials for Azure Foundry Document Intelligence.
 * Never persisted to localStorage or D1.
 */
export function getSessionAzureDocConfig(): SessionAzureDocConfig {
  try {
    return {
      endpoint: (window.sessionStorage.getItem(AZURE_DOC_ENDPOINT_KEY) ?? "").trim(),
      apiKey: (window.sessionStorage.getItem(AZURE_DOC_KEY_KEY) ?? "").trim(),
    };
  } catch {
    return { endpoint: "", apiKey: "" };
  }
}

/**
 * Stores or clears per-tab Azure Document Intelligence credentials in sessionStorage.
 */
export function setSessionAzureDocConfig(config: SessionAzureDocConfig): void {
  try {
    const endpoint = config.endpoint.trim();
    const apiKey = config.apiKey.trim();
    if (endpoint.length === 0) {
      window.sessionStorage.removeItem(AZURE_DOC_ENDPOINT_KEY);
    } else {
      window.sessionStorage.setItem(AZURE_DOC_ENDPOINT_KEY, endpoint);
    }
    if (apiKey.length === 0) {
      window.sessionStorage.removeItem(AZURE_DOC_KEY_KEY);
    } else {
      window.sessionStorage.setItem(AZURE_DOC_KEY_KEY, apiKey);
    }
  } catch {
    // Ignore storage failures in restricted contexts.
  }
}

/**
 * Builds request headers for Azure Document Intelligence when session credentials are present.
 */
export function buildAzureDocHeaders(): Record<string, string> {
  const cfg = getSessionAzureDocConfig();
  if (cfg.endpoint.length === 0 || cfg.apiKey.length === 0) {
    return {};
  }
  return {
    "X-Azure-Doc-Endpoint": cfg.endpoint,
    "X-Azure-Doc-Key": cfg.apiKey,
  };
}
