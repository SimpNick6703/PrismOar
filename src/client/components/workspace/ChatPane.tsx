import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type RefObject,
} from "react";
import { formatLocalDateTime } from "../../../shared/format-time.js";
import { TTS_LANGUAGES } from "../../doc-intel-languages.js";
import type { WorkspaceMessage } from "../../workspace-state.js";
import { getTtsPreferences } from "../../tts-prefs.js";
import { LiveAnnouncer } from "../LiveAnnouncer.js";
import { PanelHeader } from "../PanelHeader.js";
import { ScrollableRegion } from "../ScrollableRegion.js";
import { StreamingMarkdown } from "../StreamingMarkdown.js";
import { ChatComposer } from "./ChatComposer.js";
import {
  computeVisibleMessageWindow,
  countPrependedMessages,
  DEFAULT_VISIBLE_MESSAGES,
  MessageList,
  type MessageWindow,
} from "./MessageList.js";
import type { PrefillRequest, ThreadCompactionSummary } from "./parsers.js";
import type { StreamingReplyStore } from "./streaming-reply-store.js";
import { useTtsPlayer } from "./useTtsPlayer.js";
import type { StreamingReply } from "./useTurnSubmission.js";

export { computeVisibleMessageWindow, DEFAULT_VISIBLE_MESSAGES, type MessageWindow };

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

export const StreamingReplyBubble = memo(function StreamingReplyBubble({
  reply,
}: {
  readonly reply: StreamingReply;
}): ReactElement {
  return (
    <div className="msg-item assistant">
      <div className="msg-meta">
        <span>prismoar</span>
        <span className="ws-msg-actions">
          <span>{formatLocalDateTime(reply.createdAtMs)}</span>
        </span>
      </div>
      {reply.text.length === 0 ? (
        <div className="starter-meta" aria-hidden="true">
          Streaming response...
        </div>
      ) : (
        <StreamingMarkdown replyId={reply.id} text={reply.text} />
      )}
    </div>
  );
});

export const StreamingReplySubscriber = memo(function StreamingReplySubscriber({
  store,
}: {
  readonly store: StreamingReplyStore;
}): ReactElement | null {
  const reply = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  if (reply === null) {
    return null;
  }
  return <StreamingReplyBubble reply={reply} />;
});

export interface PendingDocAttachment {
  readonly markdown: string;
  readonly language: string;
  readonly pageCount: number;
  readonly trimmedPages?: number | undefined;
  readonly originalPages?: number | undefined;
  readonly truncatedChars: boolean;
}

export interface ChatPaneProps {
  readonly lastRequestId: string | null;
  readonly activeTopicTitle: string;
  readonly activeThreadId?: string | null;
  readonly signedIn: boolean;
  readonly onSignInClick?: (() => void) | undefined;
  readonly messages: readonly WorkspaceMessage[];
  readonly sending: boolean;
  readonly streamingReplyStore?: StreamingReplyStore | null | undefined;
  readonly streamingReply?: StreamingReply | null | undefined;
  readonly streamingMessageId?: string | null;
  readonly streamStatusMessage?: string | null;
  readonly prefillRequest: PrefillRequest | null;
  readonly pendingAttachment?: PendingDocAttachment | null | undefined;
  readonly onRemoveAttachment?: (() => void) | undefined;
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
  streamingReplyStore = null,
  streamingReply = null,
  streamingMessageId = null,
  streamStatusMessage = null,
  prefillRequest,
  pendingAttachment = null,
  onRemoveAttachment,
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

  const speechLanguageRef = useRef<string>(speechLanguage);
  speechLanguageRef.current = speechLanguage;
  const messageCountRef = useRef<number>(messages.length);
  messageCountRef.current = messages.length;
  const prevMessagesMetaRef = useRef<{
    readonly threadId: string | null;
    readonly signedIn: boolean;
    readonly firstId: string | null;
  }>({
    threadId: activeThreadId,
    signedIn,
    firstId: messages[0]?.id ?? null,
  });

  useEffect(() => {
    stop();
    setVisibleCount(DEFAULT_VISIBLE_MESSAGES);
    prevMessagesMetaRef.current = {
      threadId: activeThreadId,
      signedIn,
      firstId: messages[0]?.id ?? null,
    };
  }, [activeThreadId, signedIn, stop]);

  useEffect(() => {
    const prev = prevMessagesMetaRef.current;
    const nextFirstId = messages[0]?.id ?? null;
    if (prev.threadId !== activeThreadId || prev.signedIn !== signedIn) {
      prevMessagesMetaRef.current = {
        threadId: activeThreadId,
        signedIn,
        firstId: nextFirstId,
      };
      return;
    }
    const prependedCount = countPrependedMessages(prev.firstId, messages);
    prevMessagesMetaRef.current = {
      threadId: activeThreadId,
      signedIn,
      firstId: nextFirstId,
    };
    if (prependedCount > 0) {
      setVisibleCount((prevCount) => Math.max(prevCount + prependedCount, messages.length));
    }
  }, [activeThreadId, signedIn, messages]);

  const handleToggleSpeak = useCallback(
    (messageId: string, text: string): Promise<void> =>
      toggleSpeak(messageId, text, speechLanguageRef.current),
    [toggleSpeak],
  );

  const handleRevealEarlierLocal = useCallback((): void => {
    setVisibleCount((prev) =>
      computeVisibleMessageWindow(messageCountRef.current, prev).nextVisibleCount,
    );
  }, []);

  function cycleChatHeight(): void {
    setChatHeight((prev) => {
      const next =
        CHAT_HEIGHT_ORDER[(CHAT_HEIGHT_ORDER.indexOf(prev) + 1) % CHAT_HEIGHT_ORDER.length] ??
        "md";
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
        <ScrollableRegion
          className="msg-list ws-msg-scroll"
          role="log"
          ariaLive="polite"
          ariaBusy={streamingReply !== null || streamingMessageId !== null || sending}
          label="Conversation history"
        >
          <MessageList
            messages={messages}
            signedIn={signedIn}
            activeTtsMessageId={activeMessageId}
            ttsStatus={status}
            ttsErrorMessage={errorMessage}
            onToggleSpeak={handleToggleSpeak}
            onContinueReply={
              signedIn ? () => void onSubmitMessage("Continue exactly where you left off.") : undefined
            }
            sending={sending}
            compaction={compaction}
            hasMoreMessages={hasMoreMessages}
            loadingEarlier={loadingEarlier}
            onLoadEarlier={onLoadEarlier}
            visibleCount={visibleCount}
            onRevealEarlierLocal={handleRevealEarlierLocal}
          />
          {streamingReplyStore !== null ? (
            <StreamingReplySubscriber store={streamingReplyStore} />
          ) : (
            streamingReply !== null && <StreamingReplyBubble reply={streamingReply} />
          )}
        </ScrollableRegion>
        {pendingAttachment !== null && (
          <div className="ws-attachment-chip" role="status">
            <span>
              Attached doc: {pendingAttachment.pageCount} page(s) · {pendingAttachment.language} ·{" "}
              {pendingAttachment.markdown.length.toLocaleString()} chars
              {pendingAttachment.trimmedPages !== undefined &&
                pendingAttachment.originalPages !== undefined &&
                ` (first ${pendingAttachment.trimmedPages} of ${pendingAttachment.originalPages} pages)`}
              {pendingAttachment.truncatedChars ? " (capped at 64K chars)" : ""}
            </span>
            {onRemoveAttachment !== undefined && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={onRemoveAttachment}
                aria-label="Remove attached document notes"
              >
                Remove
              </button>
            )}
          </div>
        )}
        <ChatComposer
          sending={sending}
          prefillRequest={prefillRequest}
          onSubmitMessage={onSubmitMessage}
        />
      </div>
    </div>
  );
}
