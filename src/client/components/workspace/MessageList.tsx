import { memo, type ReactElement } from "react";
import { formatLocalDateTime } from "../../../shared/format-time.js";
import { isTokenLimitFinishReason } from "../../../shared/reasoning.js";
import type { WorkspaceMessage } from "../../workspace-state.js";
import { SafeMarkdown } from "../SafeMarkdown.js";
import type { ThreadCompactionSummary } from "./parsers.js";
import type { TtsStatus } from "./useTtsPlayer.js";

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

/**
 * Returns the number of newly prepended older messages before the prior first
 * message ID for the active thread.
 */
export function countPrependedMessages(
  previousFirstId: string | null,
  nextMessages: readonly WorkspaceMessage[],
): number {
  if (previousFirstId === null || nextMessages.length === 0) {
    return 0;
  }
  if (nextMessages[0]?.id === previousFirstId) {
    return 0;
  }
  const priorFirstIndex = nextMessages.findIndex((msg) => msg.id === previousFirstId);
  return priorFirstIndex > 0 ? priorFirstIndex : 0;
}

export interface MessageListProps {
  readonly messages: readonly WorkspaceMessage[];
  readonly signedIn: boolean;
  readonly activeTtsMessageId: string | null;
  readonly ttsStatus: TtsStatus;
  readonly ttsErrorMessage: string | null;
  readonly onToggleSpeak: (messageId: string, text: string) => Promise<void>;
  readonly onContinueReply?: (() => void) | undefined;
  readonly sending?: boolean | undefined;
  readonly compaction?: ThreadCompactionSummary | null | undefined;
  readonly hasMoreMessages?: boolean | undefined;
  readonly loadingEarlier?: boolean | undefined;
  readonly onLoadEarlier?: (() => Promise<void>) | undefined;
  readonly visibleCount: number;
  readonly onRevealEarlierLocal: () => void;
}

export const MessageList = memo(function MessageList({
  messages,
  signedIn,
  activeTtsMessageId,
  ttsStatus,
  ttsErrorMessage,
  onToggleSpeak,
  onContinueReply,
  sending = false,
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
    <>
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
                isTokenLimitFinishReason(msg.finishReason) ? (
                  <div className="ws-finish-notice" role="status">
                    <span>
                      The model used its entire output token budget on reasoning before emitting
                      visible text. Lower Reasoning Effort, narrow the prompt, or switch models.
                    </span>
                  </div>
                ) : (
                  <div className="starter-meta" aria-hidden="true">
                    Streaming response...
                  </div>
                )
              ) : (
                <>
                  <SafeMarkdown text={msg.text} />
                  {isTokenLimitFinishReason(msg.finishReason) && (
                    <div className="ws-finish-notice" role="status">
                      <span>Stopped at the model output token limit (partial reply shown).</span>
                      {onContinueReply !== undefined && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={sending}
                          onClick={onContinueReply}
                        >
                          Continue
                        </button>
                      )}
                    </div>
                  )}
                  {msg.finishReason === "content_filter" && (
                    <div className="ws-finish-notice" role="status">
                      <span>Generation stopped due to the provider content filter.</span>
                    </div>
                  )}
                </>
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
    </>
  );
});
