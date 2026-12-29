import type { MutableRefObject } from "react";

export interface PendingStreamFlush {
  readonly threadId: string;
  readonly token: number;
  readonly signal: AbortSignal;
  readonly id: string;
  readonly createdAtMs: number;
  readonly getText: () => string;
}

export interface StreamFlushDeps {
  readonly isMounted: () => boolean;
  readonly activeThreadIdRef: MutableRefObject<string | null>;
  readonly isTokenCurrent: (threadId: string, token: number) => boolean;
  readonly requestFrame?: (cb: () => void) => number;
  readonly cancelFrame?: (id: number) => void;
  readonly onCommitFlush: (flush: PendingStreamFlush) => void;
}

export interface StreamFlushScheduler {
  readonly schedule: (nextFlush: PendingStreamFlush, fallbackSyncFlush: () => void) => void;
  readonly cancelAll: () => void;
  readonly cancelForThread: (threadId: string) => void;
  readonly cancelForTurn: (threadId: string, token: number) => void;
}

/**
 * Coalesces per-token SSE deltas into at most one UI update per animation frame,
 * verifying submission-token ownership before cancelling or executing callbacks.
 */
export function createStreamFlushScheduler(deps: StreamFlushDeps): StreamFlushScheduler {
  let pendingFrameId: number | null = null;
  let pendingFlush: PendingStreamFlush | null = null;

  const resolveRequestFrame = (): ((cb: () => void) => number) | null => {
    if (deps.requestFrame !== undefined) {
      return deps.requestFrame;
    }
    if (typeof globalThis.requestAnimationFrame === "function") {
      return (cb) => globalThis.requestAnimationFrame(cb);
    }
    return null;
  };

  const resolveCancelFrame = (): ((id: number) => void) | null => {
    if (deps.cancelFrame !== undefined) {
      return deps.cancelFrame;
    }
    if (typeof globalThis.cancelAnimationFrame === "function") {
      return (id) => globalThis.cancelAnimationFrame(id);
    }
    return null;
  };

  const cancelAll = (): void => {
    if (pendingFrameId !== null) {
      const idToCancel = pendingFrameId;
      pendingFrameId = null;
      resolveCancelFrame()?.(idToCancel);
    }
    pendingFlush = null;
  };

  const cancelForThread = (threadId: string): void => {
    if (pendingFlush !== null && pendingFlush.threadId === threadId) {
      cancelAll();
    }
  };

  const cancelForTurn = (threadId: string, token: number): void => {
    if (
      pendingFlush !== null &&
      pendingFlush.threadId === threadId &&
      pendingFlush.token === token
    ) {
      cancelAll();
    }
  };

  const schedule = (
    nextFlush: PendingStreamFlush,
    fallbackSyncFlush: () => void,
  ): void => {
    const scheduleFrame = resolveRequestFrame();
    if (scheduleFrame === null) {
      fallbackSyncFlush();
      return;
    }
    if (
      pendingFlush !== null &&
      (pendingFlush.threadId !== nextFlush.threadId ||
        pendingFlush.token !== nextFlush.token)
    ) {
      cancelAll();
    }
    pendingFlush = nextFlush;
    if (pendingFrameId === null) {
      pendingFrameId = scheduleFrame(() => {
        pendingFrameId = null;
        const next = pendingFlush;
        pendingFlush = null;
        if (
          next === null ||
          !deps.isMounted() ||
          next.signal.aborted ||
          !deps.isTokenCurrent(next.threadId, next.token) ||
          deps.activeThreadIdRef.current !== next.threadId
        ) {
          return;
        }
        deps.onCommitFlush(next);
      });
    }
  };

  return {
    schedule,
    cancelAll,
    cancelForThread,
    cancelForTurn,
  };
}
