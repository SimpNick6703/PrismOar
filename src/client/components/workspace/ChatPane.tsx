import { memo, useEffect, useState, type FormEvent, type ReactElement } from "react";
import { formatLocalDateTime } from "../../../shared/format-time.js";
import type { WorkspaceMessage } from "../../workspace-state.js";
import { FormField } from "../FormField.js";
import { SafeMarkdown } from "../SafeMarkdown.js";
import type { PrefillRequest } from "./parsers.js";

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
      <button type="submit" className="btn btn-primary" disabled={sending}>
        {sending ? "..." : "Send"}
      </button>
    </form>
  );
});

interface MessageListProps {
  readonly messages: readonly WorkspaceMessage[];
}

const MessageList = memo(function MessageList({ messages }: MessageListProps): ReactElement {
  return (
    <div className="msg-list ws-msg-scroll">
      {messages.map((msg) => (
        <div key={msg.id} className={`msg-item ${msg.role}`}>
          <div className="msg-meta">
            <span>{msg.role === "user" ? "you" : "prismoar"}</span>
            <span>{formatLocalDateTime(msg.createdAtMs)}</span>
          </div>
          {msg.role === "assistant" ? <SafeMarkdown text={msg.text} /> : <div>{msg.text}</div>}
        </div>
      ))}
    </div>
  );
});

export interface ChatPaneProps {
  readonly lastRequestId: string | null;
  readonly activeTopicTitle: string;
  readonly signedIn: boolean;
  readonly onSignInClick?: (() => void) | undefined;
  readonly messages: readonly WorkspaceMessage[];
  readonly sending: boolean;
  readonly prefillRequest: PrefillRequest | null;
  readonly onSubmitMessage: (trimmedText: string) => Promise<boolean>;
}

export function ChatPane({
  lastRequestId,
  activeTopicTitle,
  signedIn,
  onSignInClick,
  messages,
  sending,
  prefillRequest,
  onSubmitMessage,
}: ChatPaneProps): ReactElement {
  return (
    <div className="panel ws-chat-panel">
      <div className="panel-head">
        <strong>CONVERSATION</strong>
        <span className="starter-meta">
          {lastRequestId !== null ? `req: ${lastRequestId.slice(0, 8)}` : activeTopicTitle}
        </span>
      </div>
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
        <MessageList messages={messages} />
        <ChatComposer
          sending={sending}
          prefillRequest={prefillRequest}
          onSubmitMessage={onSubmitMessage}
        />
      </div>
    </div>
  );
}
