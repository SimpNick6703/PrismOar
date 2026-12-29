import { useCallback, useEffect, useRef, useState } from "react";
import type { CartridgeBundle } from "../../shared/cartridge-schema.js";
import {
  createWorkspacePrefetch,
  type WorkspacePrefetch,
} from "../components/workspace/workspace-prefetch.js";
import type { RouteTab } from "../routes.js";
import { fetchStarterBundles, formatStarterLoadError } from "../starters.js";

let workspaceChunkPromise: Promise<typeof import("../components/WorkspaceView.js")> | null = null;

/**
 * Lazily preloads and caches the WorkspaceView chunk promise.
 */
export function loadWorkspaceViewModule(): Promise<
  typeof import("../components/WorkspaceView.js")
> {
  if (workspaceChunkPromise === null) {
    const pending = import("../components/WorkspaceView.js").catch((err: unknown) => {
      if (workspaceChunkPromise === pending) {
        workspaceChunkPromise = null;
      }
      throw err;
    });
    workspaceChunkPromise = pending;
  }
  return workspaceChunkPromise;
}

function preloadWorkspaceViewModule(): void {
  void loadWorkspaceViewModule().catch(() => undefined);
}

export interface UseWorkspaceLaunchParams {
  readonly route: RouteTab;
  readonly signedIn: boolean;
  readonly workspaceThreadsLoaded: boolean;
  readonly navigate: (next: RouteTab) => void;
}

export interface UseWorkspaceLaunchResult {
  readonly starters: readonly CartridgeBundle[];
  readonly activeBundle: CartridgeBundle | null;
  readonly setActiveBundle: (next: CartridgeBundle | null) => void;
  readonly startersLoading: boolean;
  readonly starterError: string | null;
  readonly pendingTopic: string | null;
  readonly launchThreadId: string | null;
  readonly workspacePrefetch: WorkspacePrefetch | null;
  readonly loadStarters: () => Promise<void>;
  readonly ensureWorkspacePrefetch: () => void;
  readonly cancelWorkspacePrefetch: () => void;
  readonly handleStartCustomPath: (topic: string, mode: CartridgeBundle["mode"]) => void;
  readonly handleOpenRecentPath: (threadId: string) => void;
  readonly handleOpenStarter: (starterId: string) => void;
  readonly handleClearLaunchState: () => void;
}

/**
 * Coordinates starter bundle loading, launch intent (custom topic, starter, or
 * recent thread), and parallel workspace API prefetching keyed on full
 * workspaceThreadsLoaded state.
 */
export function useWorkspaceLaunch({
  route,
  signedIn,
  workspaceThreadsLoaded,
  navigate,
}: UseWorkspaceLaunchParams): UseWorkspaceLaunchResult {
  const [starters, setStarters] = useState<readonly CartridgeBundle[]>([]);
  const [activeBundle, setActiveBundle] = useState<CartridgeBundle | null>(null);
  const [startersLoading, setStartersLoading] = useState<boolean>(true);
  const [starterError, setStarterError] = useState<string | null>(null);
  const starterLoadSeqRef = useRef<number>(0);
  const startersRequestedRef = useRef(false);
  const pendingStarterIdRef = useRef<string | null>(null);
  const pendingModeRef = useRef<CartridgeBundle["mode"] | null>(null);
  const [pendingTopic, setPendingTopic] = useState<string | null>(null);
  const [launchThreadId, setLaunchThreadId] = useState<string | null>(null);
  const [workspacePrefetch, setWorkspacePrefetch] = useState<WorkspacePrefetch | null>(null);
  const workspacePrefetchRef = useRef<WorkspacePrefetch | null>(null);
  const workspaceThreadsLoadedRef = useRef<boolean>(workspaceThreadsLoaded);
  workspaceThreadsLoadedRef.current = workspaceThreadsLoaded;
  const launchThreadIdRef = useRef<string | null>(launchThreadId);
  launchThreadIdRef.current = launchThreadId;

  const cancelWorkspacePrefetch = useCallback((): void => {
    if (workspacePrefetchRef.current !== null) {
      workspacePrefetchRef.current.cancel();
      workspacePrefetchRef.current = null;
      setWorkspacePrefetch(null);
    }
  }, []);

  const loadStarters = useCallback(async (): Promise<void> => {
    const seq = ++starterLoadSeqRef.current;
    setStartersLoading(true);
    setStarterError(null);
    try {
      const responses = await fetchStarterBundles();
      if (seq !== starterLoadSeqRef.current) {
        return;
      }
      if (responses.length === 0) {
        setStarterError("No starter bundles available.");
        setStartersLoading(false);
        startersRequestedRef.current = false;
        return;
      }
      setStarters(responses);
      const desiredStarterId = pendingStarterIdRef.current;
      pendingStarterIdRef.current = null;
      const desiredMode = pendingModeRef.current;
      pendingModeRef.current = null;
      setActiveBundle((prev) => {
        if (desiredStarterId !== null) {
          return responses.find((s) => s.id === desiredStarterId) ?? responses[0] ?? null;
        }
        if (prev !== null) {
          return prev;
        }
        if (desiredMode !== null) {
          return responses.find((s) => s.mode === desiredMode) ?? responses[0] ?? null;
        }
        return responses[0] ?? null;
      });
      setStartersLoading(false);
    } catch (err: unknown) {
      if (seq !== starterLoadSeqRef.current) {
        return;
      }
      setStarterError(formatStarterLoadError(err));
      setStartersLoading(false);
      startersRequestedRef.current = false;
    }
  }, []);

  const beginWorkspacePrefetch = useCallback(
    (isSignedIn: boolean, threadId: string | null): void => {
      preloadWorkspaceViewModule();
      if (!startersRequestedRef.current) {
        startersRequestedRef.current = true;
        void loadStarters();
      }
      if (isSignedIn) {
        workspacePrefetchRef.current?.cancel();
        const nextPrefetch = createWorkspacePrefetch({
          includeThreads: !workspaceThreadsLoaded,
          threadId,
        });
        workspacePrefetchRef.current = nextPrefetch;
        setWorkspacePrefetch(nextPrefetch);
      }
    },
    [loadStarters, workspaceThreadsLoaded],
  );

  const ensureWorkspacePrefetch = useCallback((): void => {
    if (workspacePrefetchRef.current !== null) {
      return;
    }
    preloadWorkspaceViewModule();
    if (!startersRequestedRef.current) {
      startersRequestedRef.current = true;
      void loadStarters();
    }
    const nextPrefetch = createWorkspacePrefetch({
      includeThreads: !workspaceThreadsLoadedRef.current,
      threadId: launchThreadIdRef.current,
    });
    workspacePrefetchRef.current = nextPrefetch;
    setWorkspacePrefetch(nextPrefetch);
  }, [loadStarters]);

  useEffect(() => {
    if (route !== "workspace") {
      cancelWorkspacePrefetch();
      return;
    }
    preloadWorkspaceViewModule();
    if (!startersRequestedRef.current) {
      startersRequestedRef.current = true;
      void loadStarters();
    }
  }, [route, loadStarters, cancelWorkspacePrefetch]);

  useEffect(() => {
    return () => {
      starterLoadSeqRef.current += 1;
      workspacePrefetchRef.current?.cancel();
      workspacePrefetchRef.current = null;
    };
  }, []);

  const handleStartCustomPath = useCallback(
    (topic: string, mode: CartridgeBundle["mode"]): void => {
      pendingStarterIdRef.current = null;
      const match = starters.find((s) => s.mode === mode) ?? starters[0] ?? null;
      if (match !== null) {
        setActiveBundle(match);
        pendingModeRef.current = null;
      } else {
        pendingModeRef.current = mode;
      }
      setLaunchThreadId(null);
      setPendingTopic(topic);
      beginWorkspacePrefetch(signedIn, null);
      navigate("workspace");
    },
    [beginWorkspacePrefetch, navigate, signedIn, starters],
  );

  const handleOpenRecentPath = useCallback(
    (threadId: string): void => {
      setPendingTopic(null);
      setLaunchThreadId(threadId);
      beginWorkspacePrefetch(signedIn, threadId);
      navigate("workspace");
    },
    [beginWorkspacePrefetch, navigate, signedIn],
  );

  const handleOpenStarter = useCallback(
    (starterId: string): void => {
      pendingModeRef.current = null;
      const match = starters.find((s) => s.id === starterId) ?? null;
      if (match !== null) {
        pendingStarterIdRef.current = null;
        setActiveBundle(match);
      } else {
        pendingStarterIdRef.current = starterId;
        setActiveBundle(null);
      }
      setLaunchThreadId(null);
      setPendingTopic(null);
      beginWorkspacePrefetch(signedIn, null);
      navigate("workspace");
    },
    [beginWorkspacePrefetch, navigate, signedIn, starters],
  );

  const handleClearLaunchState = useCallback((): void => {
    setPendingTopic(null);
    setLaunchThreadId(null);
  }, []);

  return {
    starters,
    activeBundle,
    setActiveBundle,
    startersLoading,
    starterError,
    pendingTopic,
    launchThreadId,
    workspacePrefetch,
    loadStarters,
    ensureWorkspacePrefetch,
    cancelWorkspacePrefetch,
    handleStartCustomPath,
    handleOpenRecentPath,
    handleOpenStarter,
    handleClearLaunchState,
  };
}
