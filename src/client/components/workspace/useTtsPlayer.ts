import { useCallback, useEffect, useRef, useState } from "react";
import { parseApiEnvelope } from "../../../shared/runtime-guards.js";
import { getSessionByokKey, readCookie } from "../../api.js";
import { getTtsPreferences, type TtsReadingMode } from "../../tts-prefs.js";

const MAX_TTS_TEXT_CHARS = 2_000;
const SHORT_MESSAGE_THRESHOLD_CHARS = 450;
const SUMMARY_MAX_CHARS = 520;

export type TtsStatus = "idle" | "loading" | "playing" | "error";

export interface TtsPlayerState {
  readonly activeMessageId: string | null;
  readonly status: TtsStatus;
  readonly errorMessage: string | null;
  readonly toggleSpeak: (
    messageId: string,
    markdownText: string,
    language?: string,
  ) => Promise<void>;
  readonly stop: () => void;
}

function cleanLineForSpeech(line: string): string {
  return line
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\$[^$]*\$/g, " ")
    .replace(/\\\([^)]*\\\)/g, " ")
    .replace(/[*_~>|#\\[\]{}]+/g, " ")
    .replace(/^\s*(?:[-*]|\d+[.)])\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function extractHeadings(markdown: string): string[] {
  const withoutCode = markdown.replace(/```[\s\S]*?```/g, "\n");
  const headings: string[] = [];
  for (const rawLine of withoutCode.split(/\r?\n/)) {
    const match = /^\s*#{1,6}\s+(.+)$/.exec(rawLine);
    if (match?.[1] !== undefined) {
      const cleaned = cleanLineForSpeech(match[1]).replace(/[.!?:;,\s]+$/, "");
      if (cleaned.length > 0) {
        headings.push(cleaned);
      }
    }
  }
  return headings;
}

function extractCleanedBody(markdown: string): string {
  const stripped = markdown
    .replace(/```[\s\S]*?```/g, "\n")
    .replace(/\$\$[\s\S]*?\$\$/g, "\n")
    .replace(/\\\[[\s\S]*?\\\]/g, "\n");

  const lines: string[] = [];
  for (const rawLine of stripped.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    // Skip Markdown table rows/separators and horizontal rules for natural speech.
    if (/^[-*_]{3,}$/.test(trimmed)) continue;
    if (trimmed.includes("|") && (trimmed.startsWith("|") || /\|[\s:-]+\|/.test(trimmed))) continue;
    const cleaned = cleanLineForSpeech(trimmed);
    if (cleaned.length === 0) continue;
    lines.push(/[.!?]$/.test(cleaned) ? cleaned : `${cleaned}.`);
  }
  return lines.join(" ").replace(/\s+/g, " ").trim();
}

function extractIntroSentence(markdown: string): string {
  const stripped = markdown
    .replace(/```[\s\S]*?```/g, "\n")
    .replace(/\$\$[\s\S]*?\$\$/g, "\n")
    .replace(/\\\[[\s\S]*?\\\]/g, "\n");

  for (const rawLine of stripped.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    if (/^#{1,6}\s+/.test(trimmed)) continue;
    if (/^[-*_]{3,}$/.test(trimmed)) continue;
    if (trimmed.includes("|")) continue;
    const cleaned = cleanLineForSpeech(trimmed);
    if (cleaned.length >= 16) {
      const firstSentence = /^(.+?[.!?])(?:\s|$)/.exec(cleaned)?.[1] ?? cleaned;
      return firstSentence.slice(0, 220).trim();
    }
  }
  return "";
}

/**
 * Prepares clean, symbol-free spoken text from Markdown.
 * - `summary` (default): speaks short notes directly; for long text, speaks a brief intro plus headings/sections.
 * - `headings`: speaks only headings/section names (falls back to first sentence when no headings exist).
 * - `full`: speaks full cleaned text (capped at 2000 characters), with code, tables, and LaTeX removed.
 */
export function stripMarkdownForTts(
  markdown: string,
  mode: TtsReadingMode = "summary",
): string {
  const headings = extractHeadings(markdown);
  const fullCleaned = extractCleanedBody(markdown);

  if (mode === "headings") {
    if (headings.length > 0) {
      return `Sections: ${headings.join(". ")}.`.slice(0, SUMMARY_MAX_CHARS).trim();
    }
    return extractIntroSentence(markdown) || fullCleaned.slice(0, SHORT_MESSAGE_THRESHOLD_CHARS).trim();
  }

  if (mode === "summary" && fullCleaned.length > SHORT_MESSAGE_THRESHOLD_CHARS) {
    const intro = extractIntroSentence(markdown);
    if (headings.length > 0) {
      const list = headings.slice(0, 12).join(". ");
      const combined = intro.length > 0 ? `${intro} Sections covered: ${list}.` : `Sections covered: ${list}.`;
      return combined.slice(0, SUMMARY_MAX_CHARS).trim();
    }
    if (intro.length > 0) {
      return intro.slice(0, SHORT_MESSAGE_THRESHOLD_CHARS).trim();
    }
    return fullCleaned.slice(0, SHORT_MESSAGE_THRESHOLD_CHARS).trim();
  }

  return fullCleaned.slice(0, MAX_TTS_TEXT_CHARS).trim();
}

function parseNull(value: unknown): null {
  return value === null ? null : null;
}

/**
 * Manages Bulbul TTS playback via POST /api/tts using saved user TTS preferences
 * (model, voice, language, reading mode, pace) with cleanup on stop/unmount.
 */
export function useTtsPlayer(): TtsPlayerState {
  const [activeMessageId, setActiveMessageId] = useState<string | null>(null);
  const [status, setStatus] = useState<TtsStatus>("idle");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const objectUrlRef = useRef<string | null>(null);

  const cleanupMedia = useCallback((): void => {
    abortRef.current?.abort();
    abortRef.current = null;
    if (audioRef.current !== null) {
      audioRef.current.pause();
      audioRef.current.src = "";
      audioRef.current = null;
    }
    if (objectUrlRef.current !== null) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
  }, []);

  const stop = useCallback((): void => {
    cleanupMedia();
    setActiveMessageId(null);
    setStatus("idle");
    setErrorMessage(null);
  }, [cleanupMedia]);

  useEffect(() => cleanupMedia, [cleanupMedia]);

  const toggleSpeak = useCallback(
    async (
      messageId: string,
      markdownText: string,
      languageOverride?: string,
    ): Promise<void> => {
      if (activeMessageId === messageId && (status === "loading" || status === "playing")) {
        stop();
        return;
      }

      cleanupMedia();
      const prefs = getTtsPreferences();
      const plainText = stripMarkdownForTts(markdownText, prefs.mode);
      if (plainText.length === 0) {
        setActiveMessageId(messageId);
        setStatus("error");
        setErrorMessage("Nothing speakable in this message.");
        return;
      }

      const controller = new AbortController();
      abortRef.current = controller;
      setActiveMessageId(messageId);
      setStatus("loading");
      setErrorMessage(null);

      try {
        const headers = new Headers({ "Content-Type": "application/json" });
        const csrf = readCookie("__Host-csrf");
        if (csrf.length > 0) {
          headers.set("X-CSRF-Token", csrf);
        }
        const sessionKey = getSessionByokKey();
        if (sessionKey.length > 0) {
          headers.set("X-Sarvam-Key", sessionKey);
        }

        const language = (languageOverride ?? prefs.language).trim();
        const res = await fetch("/api/tts", {
          method: "POST",
          headers,
          body: JSON.stringify({
            text: plainText,
            model: prefs.model,
            pace: prefs.pace,
            ...(prefs.voice.length > 0 ? { voice: prefs.voice } : {}),
            ...(language.length > 0 ? { language } : {}),
          }),
          signal: controller.signal,
        });

        if (controller.signal.aborted) {
          return;
        }

        if (!res.ok) {
          let message = `Audio failed (${res.status}).`;
          try {
            const raw: unknown = await res.json();
            const parsed = parseApiEnvelope(raw, parseNull);
            if (parsed !== null) {
              message = parsed.message;
            }
          } catch {
            // Keep generic status fallback.
          }
          setStatus("error");
          setErrorMessage(message);
          return;
        }

        const contentType = (res.headers.get("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
        if (!contentType.startsWith("audio/")) {
          setStatus("error");
          setErrorMessage("Received unsupported audio format.");
          return;
        }

        const blob = await res.blob();
        if (controller.signal.aborted) {
          return;
        }

        const objectUrl = URL.createObjectURL(blob);
        objectUrlRef.current = objectUrl;
        const audio = new Audio(objectUrl);
        audioRef.current = audio;
        audio.onended = () => {
          if (objectUrlRef.current === objectUrl) {
            cleanupMedia();
            setActiveMessageId(null);
            setStatus("idle");
          }
        };
        audio.onerror = () => {
          if (objectUrlRef.current === objectUrl) {
            cleanupMedia();
            setStatus("error");
            setErrorMessage("Could not play audio.");
          }
        };

        await audio.play();
        if (!controller.signal.aborted) {
          setStatus("playing");
        }
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        cleanupMedia();
        setStatus("error");
        setErrorMessage("Speech playback failed.");
      }
    },
    [activeMessageId, status, cleanupMedia, stop],
  );

  return { activeMessageId, status, errorMessage, toggleSpeak, stop };
}
