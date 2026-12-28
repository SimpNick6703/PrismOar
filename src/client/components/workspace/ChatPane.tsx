import {
  memo,
  useEffect,
  useState,
  type FormEvent,
  type ReactElement,
  type RefObject,
} from "react";
import { formatLocalDateTime } from "../../../shared/format-time.js";
import { TTS_LANGUAGES } from "../../doc-intel-languages.js";
import type { WorkspaceMessage } from "../../workspace-state.js";
import { getTtsPreferences } from "../../tts-prefs.js";
import { FormField } from "../FormField.js";
import { LiveAnnouncer } from "../LiveAnnouncer.js";
import { PanelHeader } from "../PanelHeader.js";
import { SafeMarkdown } from "../SafeMarkdown.js";
import { ScrollableRegion } from "../ScrollableRegion.js";
import type { PrefillRequest, ThreadCompactionSummary } from "./parsers.js";
import { useTtsPlayer, type TtsStatus } from "./useTtsPlayer.js";

export const DEFAULT_VISIBLE_MESSAGES = 30;

export interface MessageWindow {
  readonly startIndex: number;
  readonly hiddenCount: number;
  readonly nextVisibleCount: number;
}

/**
 * Computes the client-side render window for long loaded transcripts (>30 messages).
 */
export function computeVisibleMessageWindow(
  totalCount: number,
  visibleCount: number,
  chunkSize = DEFAULT_VISIBLE_MESSAGES,
): MessageWindow {
  const safeChunk = Math.max(1, Math.floor(chunkSize));
  const safeVisible = Math.max(safeChunk, Math.floor(visibleCount));
  if (totalCount <= safeVisible) {
    return { startIndex: 0, hiddenCount: 0, nextVisibleCount: safeVisible };
  }
  const startIndex = totalCount - safeVisible;
  return {
    startIndex,
    hiddenCount: startIndex,
    nextVisibleCount: Math.min(totalCount, safeVisible + safeChunk),
  };
}

interface ChatComposerProps {
  readonly sending: boolean;
  readonly prefillRequest: PrefillRequest | null;
  readonly onSubmitMessage: (trimmedText: string) => Promise<boolean>;
}

const ChatComposer = memo(function ChatComposer({
  sending,
  prefillRequest,
  onSubmitMessage,
}: ChatComposerProps): ReactElement {
  const [input, setInput] = useState("");

  useEffect(() => {
    if (prefillRequest !== null) {
      setInput(prefillRequest.text);
    }
  }, [prefillRequest]);

  async function handleFormSubmit(e: FormEvent): Promise<void> {
    e.preventDefault();
    const trimmed = input.trim();
    if (trimmed.length === 0 || sending) {
      return;
    }
    const shouldClear = await onSubmitMessage(trimmed);
    if (shouldClear) {
      setInput("");
    }
  }

  return (
    <form className="compose-row" onSubmit={(e) => void handleFormSubmit(e)}>
      <FormField label="Conversation message" visuallyHidden>
        {({ id }) => (
          <input
            id={id}
            type="text"
            className="text-input"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Ask a question or explore a checkpoint..."
          />
        )}
      </FormField>
      <button
        type="submit"
        className="btn btn-primary"
        disabled={sending}
        aria-label={sending ? "Sending message" : undefined}
      >
        {sending ? "..." : "Send"}
      </button>
    </form>
  );
});

interface MessageListProps {
  readonly messages: readonly WorkspaceMessage[];
  readonly signedIn: boolean;
  readonly ariaBusy: boolean;
  readonly activeTtsMessageId: string | null;
  readonly ttsStatus: TtsStatus;
  readonly ttsErrorMessage: string | null;
  readonly onToggleSpeak: (messageId: string, text: string) => Promise<void>;
  readonly compaction?: ThreadCompactionSummary | null;
  readonly hasMoreMessages?: boolean;
  readonly loadingEarlier?: boolean;
  readonly onLoadEarlier?: (() => Promise<void>) | undefined;
  readonly visibleCount: number;
  readonly onRevealEarlierLocal: () => void;
}

const MessageList = memo(function MessageList({
  messages,
  signedIn,
  ariaBusy,
  activeTtsMessageId,
  ttsStatus,
  ttsErrorMessage,
  onToggleSpeak,
  compaction = null,
  hasMoreMessages = false,
  loadingEarlier = false,
  onLoadEarlier,
  visibleCount,
  onRevealEarlierLocal,
}: MessageListProps): ReactElement {
  const windowInfo = computeVisibleMessageWindow(messages.length, visibleCount);
  const visibleMessages =
    windowInfo.startIndex > 0 ? messages.slice(windowInfo.startIndex) : messages;

  return (
    <ScrollableRegion
      className="msg-list ws-msg-scroll"
      role="log"
      ariaLive="polite"
      ariaBusy={ariaBusy}
      label="Conversation history"
    >
      {compaction !== null && (
        <div className="msg-item system" role="note" aria-label="Earlier conversation summary">
          <div className="msg-meta">
            <span>compaction summary</span>
            <span>{compaction.coveredMessageCount} earlier message(s)</span>
          </div>
          <SafeMarkdown text={compaction.summaryMarkdown} />
        </div>
      )}
      {hasMoreMessages && onLoadEarlier !== undefined && (
        <div className="ws-msg-actions">
          <button
            type="button"
            className="btn btn-sm"
            disabled={loadingEarlier}
            onClick={() => void onLoadEarlier()}
          >
            {loadingEarlier ? "Loading earlier messages..." : "Load earlier messages"}
          </button>
        </div>
      )}
      {windowInfo.hiddenCount > 0 && (
        <div className="ws-msg-actions">
          <button type="button" className="btn btn-sm" onClick={onRevealEarlierLocal}>
            Show earlier loaded messages ({windowInfo.hiddenCount} hidden)
          </button>
        </div>
      )}
      {visibleMessages.map((msg) => {
        const isActive = activeTtsMessageId === msg.id;
        const isLoading = isActive && ttsStatus === "loading";
        const isPlaying = isActive && ttsStatus === "playing";
        const showError = isActive && ttsStatus === "error" && ttsErrorMessage !== null;
        return (
          <div key={msg.id} className={`msg-item ${msg.role}`}>
            <div className="msg-meta">
              <span>
                {msg.role === "user" ? "you" : "prismoar"}
                {msg.role === "assistant" && msg.prismDecision !== undefined && (
                  <span
                    className={`ws-prism-badge${msg.prismDecision.route === "detour" ? " is-detour" : ""}`}
                    title={`Sarvam Prism (${msg.prismDecision.model}) · off-topic ${Math.round(msg.prismDecision.offTopicProb * 100)}%`}
                  >
                    Prism: {msg.prismDecision.route} {Math.round(msg.prismDecision.confidence * 100)}%
                  </span>
                )}
              </span>
              <span className="ws-msg-actions">
                {signedIn && msg.role === "assistant" && msg.text.trim().length > 0 && (
                  <button
                    type="button"
                    className="btn btn-sm ws-listen-btn"
                    aria-pressed={isPlaying}
                    aria-label={
                      isPlaying
                        ? "Stop audio playback"
                        : isLoading
                          ? "Loading audio playback"
                          : "Listen to assistant reply"
                    }
                    onClick={() => void onToggleSpeak(msg.id, msg.text)}
                  >
                    {isLoading ? "Loading..." : isPlaying ? "Stop" : "Listen"}
                  </button>
                )}
                <span>{formatLocalDateTime(msg.createdAtMs)}</span>
              </span>
            </div>
            {msg.role === "assistant" ? (
              msg.text.length === 0 ? (
                <div className="starter-meta" aria-hidden="true">
                  Streaming response...
                </div>
              ) : (
                <SafeMarkdown text={msg.text} />
              )
            ) : (
              <div>{msg.text}</div>
            )}
            {showError && (
              <div className="ws-tts-error" role="alert">
                {ttsErrorMessage}
              </div>
            )}
          </div>
        );
      })}
    </ScrollableRegion>
  );
});

export type ChatHeightPreset = "sm" | "md" | "lg";

const CHAT_HEIGHT_ORDER: readonly ChatHeightPreset[] = ["sm", "md", "lg"];
const CHAT_HEIGHT_LABELS: Readonly<Record<ChatHeightPreset, string>> = {
  sm: "Compact",
  md: "Medium",
  lg: "Tall",
};
const CHAT_HEIGHT_STORAGE_KEY = "prismoar.chatHeight";

function readInitialChatHeight(): ChatHeightPreset {
  if (typeof window === "undefined") {
    return "md";
  }
  try {
    const saved = window.localStorage.getItem(CHAT_HEIGHT_STORAGE_KEY);
    if (saved === "sm" || saved === "md" || saved === "lg") {
      return saved;
    }
  } catch {
    // Ignore storage errors.
  }
  return "md";
}

export interface ChatPaneProps {
  readonly lastRequestId: string | null;
  readonly activeTopicTitle: string;
  readonly activeThreadId?: string | null;
  readonly signedIn: boolean;
  readonly onSignInClick?: (() => void) | undefined;
  readonly messages: readonly WorkspaceMessage[];
  readonly sending: boolean;
  readonly streamingMessageId?: string | null;
  readonly streamStatusMessage?: string | null;
  readonly prefillRequest: PrefillRequest | null;
  readonly onSubmitMessage: (trimmedText: string) => Promise<boolean>;
  readonly onCollapse?: () => void;
  readonly hideButtonRef?: RefObject<HTMLButtonElement | null>;
  readonly compaction?: ThreadCompactionSummary | null;
  readonly hasMoreMessages?: boolean;
  readonly loadingEarlier?: boolean;
  readonly onLoadEarlier?: (() => Promise<void>) | undefined;
}

export function ChatPane({
  lastRequestId,
  activeTopicTitle,
  activeThreadId = null,
  signedIn,
  onSignInClick,
  messages,
  sending,
  streamingMessageId = null,
  streamStatusMessage = null,
  prefillRequest,
  onSubmitMessage,
  onCollapse,
  hideButtonRef,
  compaction = null,
  hasMoreMessages = false,
  loadingEarlier = false,
  onLoadEarlier,
}: ChatPaneProps): ReactElement {
  const { activeMessageId, status, errorMessage, toggleSpeak, stop } = useTtsPlayer();
  const [speechLanguage, setSpeechLanguage] = useState<string>(
    () => getTtsPreferences().language,
  );
  const [chatHeight, setChatHeight] = useState<ChatHeightPreset>(readInitialChatHeight);
  const [visibleCount, setVisibleCount] = useState<number>(DEFAULT_VISIBLE_MESSAGES);

  useEffect(() => {
    stop();
    setVisibleCount(DEFAULT_VISIBLE_MESSAGES);
  }, [activeThreadId, signedIn, stop]);

  function cycleChatHeight(): void {
    setChatHeight((prev) => {
      const next = CHAT_HEIGHT_ORDER[(CHAT_HEIGHT_ORDER.indexOf(prev) + 1) % CHAT_HEIGHT_ORDER.length] ?? "md";
      try {
        window.localStorage.setItem(CHAT_HEIGHT_STORAGE_KEY, next);
      } catch {
        // Ignore storage errors.
      }
      return next;
    });
  }

  return (
    <div className={`panel ws-chat-panel ws-chat-height-${chatHeight}`}>
      <PanelHeader title="CONVERSATION">
        <span className="ws-msg-actions">
          {signedIn && (
            <select
              className="text-input ws-tts-lang-select"
              value={speechLanguage}
              aria-label="Speech language"
              onChange={(e) => setSpeechLanguage(e.target.value)}
            >
              <option value="">TTS: Auto</option>
              {TTS_LANGUAGES.map((lang) => (
                <option key={lang.code} value={lang.code}>
                  {lang.label} ({lang.code})
                </option>
              ))}
            </select>
          )}
          <span className="starter-meta">
            {lastRequestId !== null ? `req: ${lastRequestId.slice(0, 8)}` : activeTopicTitle}
          </span>
          <button
            type="button"
            className="btn btn-sm ws-pane-toggle-btn"
            aria-label={`${CHAT_HEIGHT_LABELS[chatHeight]}, cycle conversation height`}
            title={`Height: ${CHAT_HEIGHT_LABELS[chatHeight]} (click to cycle, or drag bottom-right corner)`}
            onClick={cycleChatHeight}
          >
            {CHAT_HEIGHT_LABELS[chatHeight]}
          </button>
          {onCollapse !== undefined && (
            <button
              ref={hideButtonRef}
              type="button"
              className="btn btn-sm ws-pane-toggle-btn"
              aria-expanded={true}
              aria-label="Hide conversation pane"
              title="Collapse conversation pane"
              onClick={onCollapse}
            >
              Hide
            </button>
          )}
        </span>
      </PanelHeader>
      <div className="panel-body ws-chat-body">
        {!signedIn && (
          <div className="ws-guest-banner" role="status">
            <span>Guest mode records messages locally. Sign in for live AI replies.</span>
            {onSignInClick !== undefined && (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={onSignInClick}
              >
                Sign in
              </button>
            )}
          </div>
        )}
        <LiveAnnouncer
          message={streamStatusMessage ?? (sending ? "Streaming response..." : null)}
          tone="polite"
          visuallyHidden
        />
        <MessageList
          messages={messages}
          signedIn={signedIn}
          ariaBusy={streamingMessageId !== null || sending}
          activeTtsMessageId={activeMessageId}
          ttsStatus={status}
          ttsErrorMessage={errorMessage}
          onToggleSpeak={(messageId, text) =>
            toggleSpeak(messageId, text, speechLanguage || undefined)
          }
          compaction={compaction}
          hasMoreMessages={hasMoreMessages}
          loadingEarlier={loadingEarlier}
          onLoadEarlier={onLoadEarlier}
          visibleCount={visibleCount}
          onRevealEarlierLocal={() =>
            setVisibleCount((prev) =>
              computeVisibleMessageWindow(messages.length, prev).nextVisibleCount,
            )
          }
        />
        <ChatComposer
          sending={sending}
          prefillRequest={prefillRequest}
          onSubmitMessage={onSubmitMessage}
        />
      </div>
    </div>
  );
}
