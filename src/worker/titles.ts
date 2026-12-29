import {
  createChatCompletion,
  type ChatUsage,
  type OpenAiCompatConfig,
} from "./providers/ai/openai-compat.js";
import { renderPromptTemplate } from "./prompts.js";

const MAX_TITLE_WORDS = 5;
const DEFAULT_MANUAL_TITLE_MAX_LENGTH = 80;
const EMOJI_RE =
  /[#*0-9]\u{FE0F}?\u{20E3}|[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{1F1E6}-\u{1F1FF}\u{FE0E}\u{FE0F}\u{200D}\u{20E3}\u{E0020}-\u{E007F}]/gu;
const EDGE_PUNCT_RE = /^["'`\s\-–—]+|["'`.,!?;:\s\-–—]+$/g;

export const DEFAULT_TITLE_PROMPT_MD =
  "<role>\nReturn a short plain-text thread title of at most 5 words with no emojis, quotes, or trailing period.\n</role>\n<context>\n{{first_message}}\n</context>";

export interface TitleGenerationConfig extends OpenAiCompatConfig {
  readonly model: string;
}

export interface GeneratedTitle {
  readonly title: string;
  readonly source: "auto" | "fallback";
  readonly usage?: ChatUsage | undefined;
}

const THINK_BLOCK_RE = /<think>[\s\S]*?<\/think>/gi;

/**
 * Strips thinking blocks, emojis, surrounding quotes, trailing punctuation, and truncates to at most 5 words.
 *
 * Example:
 * ```ts
 * sanitizeTitle('"Debug Worker 1102 limit now."'); // "Debug Worker 1102 limit now"
 * ```
 */
export function sanitizeTitle(raw: string): string {
  const cleaned = raw
    .replace(THINK_BLOCK_RE, " ")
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
 * Strips all emoji sequences and normalizes whitespace for manual or imported thread titles,
 * bounded to maxLength characters (default 80).
 */
export function sanitizeManualTitle(
  raw: string,
  maxLength = DEFAULT_MANUAL_TITLE_MAX_LENGTH,
): string {
  const cleaned = raw
    .replace(EMOJI_RE, "")
    .replace(/\s+/g, " ")
    .replace(EDGE_PUNCT_RE, "")
    .trim();

  if (cleaned.length === 0) {
    return "";
  }
  const safeMax = Number.isFinite(maxLength) && maxLength > 0 ? Math.floor(maxLength) : DEFAULT_MANUAL_TITLE_MAX_LENGTH;
  return cleaned.slice(0, safeMax).trim();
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
 * Accumulates ChatUsage token counts across title generation attempts.
 */
export function mergeChatUsage(
  existing: ChatUsage | undefined,
  next: ChatUsage,
): ChatUsage {
  if (existing === undefined) {
    return next;
  }
  return {
    promptTokens: existing.promptTokens + next.promptTokens,
    completionTokens: existing.completionTokens + next.completionTokens,
    totalTokens: existing.totalTokens + next.totalTokens,
  };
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
  let usage: ChatUsage | undefined;
  const promptText = renderPromptTemplate(
    promptTemplateMd,
    { first_message: firstMessage.slice(0, 800) },
    ["first_message"],
  );

  // First try low reasoning effort with headroom for thinking tokens; retry once
  // without reasoning_effort if a model rejects the parameter or returns empty text.
  const attempts: ReadonlyArray<{ readonly reasoningEffort?: "low" | undefined }> = [
    { reasoningEffort: "low" },
    {},
  ];

  for (const attempt of attempts) {
    try {
      const completion = await createChatCompletion(
        config,
        {
          model: config.model,
          messages: [{ role: "user", content: promptText }],
          maxTokens: 256,
          temperature: 0.2,
          ...(attempt.reasoningEffort !== undefined
            ? { reasoningEffort: attempt.reasoningEffort }
            : {}),
        },
        fetchImpl,
      );
      usage = mergeChatUsage(usage, completion.usage);
      const title = sanitizeTitle(completion.content);
      if (title.length > 0) {
        return { title, source: "auto", usage };
      }
    } catch {
      // Retry next configuration or fall back deterministically.
    }
  }
  return { title: buildFallbackTitle(firstMessage), source: "fallback", usage };
}
