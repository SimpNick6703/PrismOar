import { memo, useEffect, useState, type FormEvent, type ReactElement } from "react";
import { FormField } from "../FormField.js";
import type { PrefillRequest } from "./parsers.js";

export interface ChatComposerProps {
  readonly sending: boolean;
  readonly prefillRequest: PrefillRequest | null;
  readonly onSubmitMessage: (trimmedText: string) => Promise<boolean>;
}

/**
 * Conversation input form that clears the submitted prompt immediately so
 * follow-up drafts typed while streaming stay intact, and restores a failed
 * prompt only when the input is still empty.
 */
export const ChatComposer = memo(function ChatComposer({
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
    setInput("");
    let succeeded = false;
    try {
      succeeded = await onSubmitMessage(trimmed);
    } catch {
      succeeded = false;
    }
    if (!succeeded) {
      setInput((current) => (current.length === 0 ? trimmed : current));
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
