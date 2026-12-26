import type { FormEvent, ReactElement } from "react";
import { formatLocalDateTime } from "../../../shared/format-time.js";
import { SafeMarkdown } from "../SafeMarkdown.js";
import type { LocalMessage } from "./types.js";

export interface ChatPaneProps {
  readonly activeTopicTitle: string;
  readonly lastRequestId: string | null;
  readonly messages: readonly LocalMessage[];
  readonly input: string;
  readonly sending: boolean;
  readonly onChangeInput: (value: string) => void;
  readonly onSubmit: (e: FormEvent) => void;
}

/**
 * Collapsible conversation pane displaying viewer-local timestamps,
 * SafeMarkdown assistant replies, and the prompt composer.
 */
export function ChatPane({
  activeTopicTitle,
  lastRequestId,
  messages,
  input,
  sending,
  onChangeInput,
  onSubmit,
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
        <div className="msg-list ws-msg-scroll">
          {messages.map((msg) => (
            <div key={msg.id} className={`msg-item ${msg.role}`}>
              <div className="msg-meta">
                <span>{msg.role === "user" ? "you" : "prismoar"}</span>
                <span>{formatLocalDateTime(msg.createdAtMs)}</span>
              </div>
              {msg.role === "assistant" ? (
                <SafeMarkdown text={msg.text} />
              ) : (
                <div>{msg.text}</div>
              )}
            </div>
          ))}
        </div>

        <form className="compose-row" onSubmit={onSubmit}>
          <input
            type="text"
            className="text-input"
            value={input}
            onChange={(e) => onChangeInput(e.target.value)}
            placeholder="Ask a question or explore a checkpoint..."
          />
          <button type="submit" className="btn btn-primary" disabled={sending}>
            {sending ? "..." : "Send"}
          </button>
        </form>
      </div>
    </div>
  );
}
