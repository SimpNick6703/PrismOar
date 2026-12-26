import {
  createChatCompletion,
  type OpenAiCompatConfig,
} from "./providers/ai/openai-compat.js";
import { renderPromptTemplate } from "./prompts.js";

const MAX_TITLE_WORDS = 5;
const EMOJI_RE = /[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu;
const EDGE_PUNCT_RE = /^["'`\s]+|["'`.,!?;:\s]+$/g;

export interface TitleGenerationConfig extends OpenAiCompatConfig {
  readonly model: string;
}

export interface GeneratedTitle {
  readonly title: string;
  readonly source: "auto" | "fallback";
}

/**
 * Strips emojis, surrounding quotes, trailing punctuation, and truncates to at most 5 words.
 *
 * Example:
 * ```ts
 * sanitizeTitle('"Debug Worker 1102 limit now."'); // "Debug Worker 1102 limit now"
 * ```
 */
export function sanitizeTitle(raw: string): string {
  const cleaned = raw
    .replace(EMOJI_RE, "")
    .replace(/\s+/g, " ")
    .replace(EDGE_PUNCT_RE, "");

  if (cleaned.length === 0) {
    return "";
  }
  const words = cleaned.split(" ").filter((word) => word.length > 0);
  return words.slice(0, MAX_TITLE_WORDS).join(" ").replace(EDGE_PUNCT_RE, "");
}

/**
 * Produces a deterministic concise fallback title when AI title generation is unavailable.
 *
 * Example:
 * ```ts
 * buildFallbackTitle("Compare Hyperdrive and HTTP sync"); // "Compare Hyperdrive and HTTP sync"
 * ```
 */
export function buildFallbackTitle(firstMessage: string): string {
  const sanitized = sanitizeTitle(firstMessage);
  return sanitized.length > 0 ? sanitized : "New learning thread";
}

/**
 * Generates a one-shot thread title using low reasoning effort with deterministic fallback.
 *
 * Example:
 * ```ts
 * const result = await generateThreadTitle(cfg, firstMessage, promptMd);
 * ```
 */
export async function generateThreadTitle(
  config: TitleGenerationConfig,
  firstMessage: string,
  promptTemplateMd: string,
  fetchImpl: typeof fetch = fetch,
): Promise<GeneratedTitle> {
  try {
    const promptText = renderPromptTemplate(
      promptTemplateMd,
      { first_message: firstMessage.slice(0, 600) },
      ["first_message"],
    );
    const completion = await createChatCompletion(
      config,
      {
        model: config.model,
        messages: [{ role: "user", content: promptText }],
        maxTokens: 32,
        temperature: 0.2,
        reasoningEffort: "low",
      },
      fetchImpl,
    );
    const title = sanitizeTitle(completion.content);
    if (title.length > 0) {
      return { title, source: "auto" };
    }
  } catch {
    // Deterministic fallback handles upstream timeouts or errors cleanly.
  }
  return { title: buildFallbackTitle(firstMessage), source: "fallback" };
}
