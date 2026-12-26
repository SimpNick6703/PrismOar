import { safeFetch } from "../../outbound-fetch.js";
import { buildEndpointUrl } from "../ai/openai-compat.js";

const DEFAULT_TIMEOUT_MS = 8_000;

export interface ModerationConfig {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly failMode: "closed" | "open";
  readonly timeoutMs?: number | undefined;
}

export interface ModerationResult {
  readonly allowed: boolean;
  readonly statusCode: 200 | 400 | 503;
  readonly responseCode: "OK" | "INPUT_FLAGGED" | "MODERATION_UNAVAILABLE";
  readonly flaggedCategories: readonly string[];
  readonly degraded: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Screens user input against an OpenAI-compatible /moderations endpoint without forcing /v2.
 * Fails closed (503 MODERATION_UNAVAILABLE) by default when the endpoint errors or times out.
 *
 * Example:
 * ```ts
 * const verdict = await moderateInput(cfg, userPrompt);
 * ```
 */
export async function moderateInput(
  config: ModerationConfig,
  inputText: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ModerationResult> {
  try {
    const endpoint = buildEndpointUrl(config.baseUrl, "/moderations");
    return await safeFetch(
      endpoint,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          model: config.model,
          input: inputText,
        }),
        timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        fetchImpl,
      },
      async (response): Promise<ModerationResult> => {
        if (!response.ok) {
          throw new Error(`Moderation upstream returned ${response.status}.`);
        }

        const raw: unknown = await response.json();
        const root = asRecord(raw);
        const results = Array.isArray(root?.["results"]) ? root["results"] : [];
        const first = asRecord(results[0]);
        if (first === null) {
          throw new Error("Moderation response missing results[0].");
        }

        const categoriesRec = asRecord(first["categories"]);
        const flaggedCategories: string[] = [];
        if (categoriesRec !== null) {
          for (const [category, flag] of Object.entries(categoriesRec)) {
            if (flag === true) {
              flaggedCategories.push(category);
            }
          }
        }

        if (first["flagged"] === true || flaggedCategories.length > 0) {
          return {
            allowed: false,
            statusCode: 400,
            responseCode: "INPUT_FLAGGED",
            flaggedCategories,
            degraded: false,
          };
        }

        return {
          allowed: true,
          statusCode: 200,
          responseCode: "OK",
          flaggedCategories: [],
          degraded: false,
        };
      },
    );
  } catch {
    if (config.failMode === "open") {
      return {
        allowed: true,
        statusCode: 200,
        responseCode: "OK",
        flaggedCategories: [],
        degraded: true,
      };
    }
    return {
      allowed: false,
      statusCode: 503,
      responseCode: "MODERATION_UNAVAILABLE",
      flaggedCategories: [],
      degraded: true,
    };
  }
}
