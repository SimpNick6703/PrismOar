import { useCallback, useEffect, useRef, useState } from "react";
import { parseApiEnvelope } from "../../../shared/runtime-guards.js";
import { getSessionByokKey, readCookie } from "../../api.js";

const MAX_TTS_TEXT_CHARS = 2_000;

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

/**
 * Strips Markdown formatting into plain speakable text capped at 2000 characters.
 */
export function stripMarkdownForTts(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_~>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_TTS_TEXT_CHARS)
    .trim();
}

function parseNull(value: unknown): null {
  return value === null ? null : null;
}

/**
 * Manages Bulbul TTS playback via POST /api/tts with abortable requests,
 * strict audio Content-Type checking, and object URL cleanup on stop/unmount.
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
      language?: string,
    ): Promise<void> => {
      if (activeMessageId === messageId && (status === "loading" || status === "playing")) {
        stop();
        return;
      }

      cleanupMedia();
      const plainText = stripMarkdownForTts(markdownText);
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

        const res = await fetch("/api/tts", {
          method: "POST",
          headers,
          body: JSON.stringify({
            text: plainText,
            ...(language !== undefined && language.length > 0 ? { language } : {}),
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
