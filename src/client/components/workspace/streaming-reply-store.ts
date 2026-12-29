import type { StreamingReply } from "./turn-submission-helpers.js";

export interface StreamingReplyStore {
  readonly getSnapshot: () => StreamingReply | null;
  readonly subscribe: (listener: () => void) => () => void;
  readonly set: (next: StreamingReply | null) => void;
}

/**
 * Lightweight external store compatible with React `useSyncExternalStore` so
 * per-frame SSE delta flushes update only subscribed streaming reply bubbles
 * without re-rendering WorkspaceView, WorkspaceToolbar, ThreadSidebar, or ChatPane.
 */
export function createStreamingReplyStore(
  initial: StreamingReply | null = null,
): StreamingReplyStore {
  let current: StreamingReply | null = initial;
  const listeners = new Set<() => void>();

  return {
    getSnapshot(): StreamingReply | null {
      return current;
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(next: StreamingReply | null): void {
      if (Object.is(current, next)) {
        return;
      }
      current = next;
      for (const listener of Array.from(listeners)) {
        listener();
      }
    },
  };
}
