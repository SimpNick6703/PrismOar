import { useCallback, useEffect, useRef, useState } from "react";
import { parseApiEnvelope } from "../../../shared/runtime-guards.js";
import { getSessionByokKey, readCookie } from "../../api.js";
import { getTtsPreferences, type TtsPreferences, type TtsReadingMode } from "../../tts-prefs.js";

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

export interface TtsAudioLike {
  src: string;
  onended: ((ev: Event) => void) | null;
  onerror: ((ev: Event | string) => void) | null;
  pause(): void;
  play(): Promise<void>;
}

export interface TtsSnapshot {
  readonly activeMessageId: string | null;
  readonly status: TtsStatus;
  readonly errorMessage: string | null;
}

export interface TtsControllerDeps {
  readonly fetchImpl?: typeof fetch;
  readonly createAudio?: (url: string) => TtsAudioLike;
  readonly createObjectUrl?: (blob: Blob) => string;
  readonly revokeObjectUrl?: (url: string) => void;
  readonly getPrefs?: () => TtsPreferences;
  readonly readCsrf?: () => string;
  readonly getSessionKey?: () => string;
  readonly onStateChange: (next: TtsSnapshot) => void;
}

export interface TtsPlayerController {
  readonly toggleSpeak: (
    messageId: string,
    markdownText: string,
    languageOverride?: string,
  ) => Promise<void>;
  readonly stop: () => void;
  readonly cleanupMedia: () => void;
}

/**
 * Dependency-injected TTS playback controller with monotonic generation guards
 * and ordered media teardown so aborted requests never overwrite newer playback
 * or trigger synchronous onerror transitions during stop().
 */
export function createTtsPlayerController(deps: TtsControllerDeps): TtsPlayerController {
  const fetchFn = deps.fetchImpl ?? fetch;
  const createAudio = deps.createAudio ?? ((url: string): TtsAudioLike => new Audio(url));
  const createObjectUrl = deps.createObjectUrl ?? ((blob: Blob) => URL.createObjectURL(blob));
  const revokeObjectUrl = deps.revokeObjectUrl ?? ((url: string) => URL.revokeObjectURL(url));
  const getPrefs = deps.getPrefs ?? getTtsPreferences;
  const readCsrf = deps.readCsrf ?? (() => readCookie("__Host-csrf"));
  const getSessionKey = deps.getSessionKey ?? getSessionByokKey;

  let activeMessageId: string | null = null;
  let status: TtsStatus = "idle";
  let errorMessage: string | null = null;
  let abortController: AbortController | null = null;
  let audio: TtsAudioLike | null = null;
  let objectUrl: string | null = null;
  let generation = 0;

  const emitState = (
    nextActiveId: string | null,
    nextStatus: TtsStatus,
    nextError: string | null,
  ): void => {
    activeMessageId = nextActiveId;
    status = nextStatus;
    errorMessage = nextError;
    deps.onStateChange({ activeMessageId, status, errorMessage });
  };

  const cleanupMedia = (): void => {
    generation += 1;
    abortController?.abort();
    abortController = null;

    const prevUrl = objectUrl;
    objectUrl = null;

    if (audio !== null) {
      const prevAudio = audio;
      audio = null;
      prevAudio.onended = null;
      prevAudio.onerror = null;
      prevAudio.pause();
      prevAudio.src = "";
    }
    if (prevUrl !== null) {
      revokeObjectUrl(prevUrl);
    }
  };

  const stop = (): void => {
    cleanupMedia();
    emitState(null, "idle", null);
  };

  const toggleSpeak = async (
    messageId: string,
    markdownText: string,
    languageOverride?: string,
  ): Promise<void> => {
    if (activeMessageId === messageId && (status === "loading" || status === "playing")) {
      stop();
      return;
    }

    cleanupMedia();
    const gen = ++generation;
    const prefs = getPrefs();
    const plainText = stripMarkdownForTts(markdownText, prefs.mode);
    if (plainText.length === 0) {
      emitState(messageId, "error", "Nothing speakable in this message.");
      return;
    }

    const controller = new AbortController();
    abortController = controller;
    emitState(messageId, "loading", null);
    const isStale = (): boolean => controller.signal.aborted || gen !== generation;

    try {
      const headers = new Headers({ "Content-Type": "application/json" });
      const csrf = readCsrf();
      if (csrf.length > 0) {
        headers.set("X-CSRF-Token", csrf);
      }
      const sessionKey = getSessionKey();
      if (sessionKey.length > 0) {
        headers.set("X-Sarvam-Key", sessionKey);
      }

      // Only fall back to saved prefs.language when languageOverride is omitted (undefined).
      // An explicit empty string ("") requests TTS Auto by omitting `language` from POST /api/tts.
      const language = (languageOverride === undefined ? prefs.language : languageOverride).trim();
      const res = await fetchFn("/api/tts", {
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

      if (isStale()) {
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
        if (isStale()) {
          return;
        }
        emitState(messageId, "error", message);
        return;
      }

      const contentType =
        (res.headers.get("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      if (!contentType.startsWith("audio/")) {
        if (isStale()) {
          return;
        }
        emitState(messageId, "error", "Received unsupported audio format.");
        return;
      }

      const blob = await res.blob();
      if (isStale()) {
        return;
      }

      const nextUrl = createObjectUrl(blob);
      objectUrl = nextUrl;
      const nextAudio = createAudio(nextUrl);
      audio = nextAudio;
      nextAudio.onended = () => {
        if (gen === generation && objectUrl === nextUrl) {
          cleanupMedia();
          emitState(null, "idle", null);
        }
      };
      nextAudio.onerror = () => {
        if (gen === generation && objectUrl === nextUrl) {
          cleanupMedia();
          emitState(messageId, "error", "Could not play audio.");
        }
      };

      await nextAudio.play();
      if (isStale()) {
        return;
      }
      emitState(messageId, "playing", null);
    } catch (err: unknown) {
      if (isStale() || (err instanceof DOMException && err.name === "AbortError")) {
        return;
      }
      cleanupMedia();
      emitState(messageId, "error", "Speech playback failed.");
    }
  };

  return { toggleSpeak, stop, cleanupMedia };
}

/**
 * Manages Bulbul TTS playback via POST /api/tts using saved user TTS preferences
 * (model, voice, language, reading mode, pace) with cleanup on stop/unmount.
 */
export function useTtsPlayer(): TtsPlayerState {
  const [snapshot, setSnapshot] = useState<TtsSnapshot>({
    activeMessageId: null,
    status: "idle",
    errorMessage: null,
  });
  const controllerRef = useRef<TtsPlayerController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = createTtsPlayerController({
      onStateChange: setSnapshot,
    });
  }

  useEffect(() => {
    const controller = controllerRef.current;
    return () => {
      controller?.cleanupMedia();
    };
  }, []);

  const stop = useCallback((): void => {
    controllerRef.current?.stop();
  }, []);

  const toggleSpeak = useCallback(
    async (
      messageId: string,
      markdownText: string,
      languageOverride?: string,
    ): Promise<void> => {
      await controllerRef.current?.toggleSpeak(messageId, markdownText, languageOverride);
    },
    [],
  );

  return {
    activeMessageId: snapshot.activeMessageId,
    status: snapshot.status,
    errorMessage: snapshot.errorMessage,
    toggleSpeak,
    stop,
  };
}
