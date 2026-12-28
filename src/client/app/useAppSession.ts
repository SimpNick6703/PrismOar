import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { formatLocalTime } from "../../shared/format-time.js";
import { apiFetch, isAbortError, readCookie } from "../api.js";
import type { AuthProviderInfo } from "../components/AuthPopover.js";
import type { RecentPathSummary } from "../components/BlueprintLanding.js";
import { captureActiveInvokerElement } from "../focus-management.js";
import type { RouteTab } from "../routes.js";
import {
  parseAuthProviders,
  parseHealthPayload,
  parseMePayload,
  parseRecentPaths,
  type HealthState,
  type MePayload,
} from "./parsers.js";

/**
 * Returns true for static legal routes served with zero Worker CPU.
 */
export function isStaticLegalRoute(route: RouteTab): boolean {
  return route === "privacy" || route === "terms";
}

export interface UseAppSessionParams {
  readonly route: RouteTab;
  readonly onSessionCleared: () => void;
  readonly onInitialWorkspaceAuth?: (() => void) | undefined;
}

export interface UseAppSessionResult {
  readonly health: HealthState;
  readonly providers: readonly AuthProviderInfo[];
  readonly me: MePayload | null;
  readonly authMenuOpen: boolean;
  readonly authReturnFocusRef: RefObject<HTMLElement | null>;
  readonly recentPaths: readonly RecentPathSummary[];
  readonly recentPathsLoaded: boolean;
  readonly workspaceThreads: readonly RecentPathSummary[];
  readonly workspaceThreadsLoaded: boolean;
  readonly checkHealth: () => Promise<void>;
  readonly handleLogout: () => Promise<void>;
  readonly handleToggleViewAs: (nextAction: "enter" | "exit") => Promise<void>;
  readonly handleAuthMenuOpenChange: (nextOpen: boolean, invoker?: HTMLElement | null) => void;
  readonly handleExternalSignInClick: () => void;
  readonly handleWorkspaceThreadsLoaded: (loaded: readonly RecentPathSummary[]) => void;
}

/**
 * Manages shell health polling, OAuth provider discovery, session state,
 * overview preview threads (/api/threads?limit=8), and full workspace thread
 * hydration state without letting the 8-item overview preview cap workspace
 * thread loading.
 */
export function useAppSession({
  route,
  onSessionCleared,
  onInitialWorkspaceAuth,
}: UseAppSessionParams): UseAppSessionResult {
  const [recentPaths, setRecentPaths] = useState<readonly RecentPathSummary[]>([]);
  const [recentPathsLoaded, setRecentPathsLoaded] = useState(false);
  const [workspaceThreads, setWorkspaceThreads] = useState<readonly RecentPathSummary[]>([]);
  const [workspaceThreadsLoaded, setWorkspaceThreadsLoaded] = useState(false);
  const [providers, setProviders] = useState<readonly AuthProviderInfo[]>([]);
  const [me, setMe] = useState<MePayload | null>(null);
  const [authMenuOpen, setAuthMenuOpen] = useState(false);
  const authReturnFocusRef = useRef<HTMLElement | null>(null);
  const [health, setHealth] = useState<HealthState>(() => ({
    status: isStaticLegalRoute(route) ? "idle" : "loading",
    requestId: null,
    checkedAt: null,
  }));

  const shellInitializedRef = useRef(false);
  const providersLoadedRef = useRef(false);
  const recentThreadsRequestedRef = useRef(false);
  const healthSeqRef = useRef<number>(0);
  const healthAbortRef = useRef<AbortController | null>(null);
  const meSeqRef = useRef<number>(0);
  const meAbortRef = useRef<AbortController | null>(null);
  const routeRef = useRef<RouteTab>(route);
  routeRef.current = route;
  const meRef = useRef<MePayload | null>(me);
  meRef.current = me;
  const onSessionClearedRef = useRef(onSessionCleared);
  onSessionClearedRef.current = onSessionCleared;
  const onInitialWorkspaceAuthRef = useRef(onInitialWorkspaceAuth);
  onInitialWorkspaceAuthRef.current = onInitialWorkspaceAuth;

  const invalidateRefreshMe = useCallback((): void => {
    meSeqRef.current += 1;
    meAbortRef.current?.abort();
    meAbortRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      healthSeqRef.current += 1;
      healthAbortRef.current?.abort();
      healthAbortRef.current = null;
      meSeqRef.current += 1;
      meAbortRef.current?.abort();
      meAbortRef.current = null;
    };
  }, []);

  const resetThreadCaches = useCallback((): void => {
    setRecentPaths([]);
    setRecentPathsLoaded(false);
    setWorkspaceThreads([]);
    setWorkspaceThreadsLoaded(false);
    recentThreadsRequestedRef.current = false;
  }, []);

  const checkHealth = useCallback(async (): Promise<void> => {
    const seq = ++healthSeqRef.current;
    healthAbortRef.current?.abort();
    const controller = new AbortController();
    healthAbortRef.current = controller;
    setHealth((prev) => ({ ...prev, status: "loading" }));
    try {
      const res = await apiFetch("/api/health", parseHealthPayload, {
        signal: controller.signal,
      });
      if (seq !== healthSeqRef.current || controller.signal.aborted) {
        return;
      }
      if (res.envelope !== null) {
        setHealth({
          status: res.ok ? "ok" : "error",
          requestId: res.envelope.requestId,
          checkedAt: formatLocalTime(res.envelope.timestamp),
        });
      } else {
        setHealth({
          status: "error",
          requestId: null,
          checkedAt: formatLocalTime(Date.now()),
        });
      }
    } catch (err: unknown) {
      if (
        seq !== healthSeqRef.current ||
        controller.signal.aborted ||
        isAbortError(err, controller.signal)
      ) {
        return;
      }
      setHealth({
        status: "error",
        requestId: null,
        checkedAt: formatLocalTime(Date.now()),
      });
    } finally {
      if (healthAbortRef.current === controller) {
        healthAbortRef.current = null;
      }
    }
  }, []);

  const refreshMe = useCallback(async (): Promise<MePayload | null> => {
    const seq = ++meSeqRef.current;
    meAbortRef.current?.abort();
    const controller = new AbortController();
    meAbortRef.current = controller;
    try {
      const meRes = await apiFetch("/api/me", parseMePayload, {
        signal: controller.signal,
      });
      if (seq !== meSeqRef.current || controller.signal.aborted) {
        return meRef.current;
      }
      if (meRes.ok && meRes.envelope?.data !== null && meRes.envelope?.data !== undefined) {
        const activeMe = meRes.envelope.data;
        if (routeRef.current === "workspace" && meRef.current === null) {
          onInitialWorkspaceAuthRef.current?.();
        }
        meRef.current = activeMe;
        setMe(activeMe);
        return activeMe;
      }
      meRef.current = null;
      setMe(null);
      resetThreadCaches();
      onSessionClearedRef.current();
      return null;
    } catch (err: unknown) {
      if (
        seq !== meSeqRef.current ||
        controller.signal.aborted ||
        isAbortError(err, controller.signal)
      ) {
        return meRef.current;
      }
      meRef.current = null;
      setMe(null);
      resetThreadCaches();
      onSessionClearedRef.current();
      return null;
    } finally {
      if (meAbortRef.current === controller) {
        meAbortRef.current = null;
      }
    }
  }, [resetThreadCaches]);

  const loadAuth = useCallback(async (): Promise<void> => {
    try {
      const shouldFetchProviders = !providersLoadedRef.current;
      const [provRes, activeMe] = await Promise.all([
        shouldFetchProviders
          ? apiFetch("/auth/providers", parseAuthProviders)
          : Promise.resolve(null),
        refreshMe(),
      ]);
      if (
        provRes !== null &&
        provRes.ok &&
        provRes.envelope?.data !== null &&
        provRes.envelope?.data !== undefined
      ) {
        setProviders(provRes.envelope.data);
        providersLoadedRef.current = true;
      }
      if (activeMe === null && meRef.current === null) {
        resetThreadCaches();
      }
    } catch {
      meRef.current = null;
      setMe(null);
    }
  }, [refreshMe, resetThreadCaches]);

  useEffect(() => {
    if (isStaticLegalRoute(route) || shellInitializedRef.current) {
      return;
    }
    shellInitializedRef.current = true;
    void checkHealth();
    void loadAuth();
  }, [route, checkHealth, loadAuth]);

  useEffect(() => {
    if (
      route !== "overview" ||
      me === null ||
      recentPathsLoaded ||
      recentThreadsRequestedRef.current
    ) {
      return;
    }
    recentThreadsRequestedRef.current = true;
    const controller = new AbortController();
    let active = true;

    async function loadRecentPaths(): Promise<void> {
      try {
        const thrRes = await apiFetch("/api/threads?limit=8", parseRecentPaths, {
          signal: controller.signal,
        });
        if (
          active &&
          !controller.signal.aborted &&
          thrRes.ok &&
          thrRes.envelope?.data !== null &&
          thrRes.envelope?.data !== undefined
        ) {
          setRecentPaths(thrRes.envelope.data);
          setRecentPathsLoaded(true);
          return;
        }
      } catch {
        // Leave recent paths empty if offline or aborted.
      }
      if (active) {
        recentThreadsRequestedRef.current = false;
      }
    }

    void loadRecentPaths();
    return () => {
      active = false;
      controller.abort();
      recentThreadsRequestedRef.current = false;
    };
  }, [route, me, recentPathsLoaded]);

  const handleLogout = useCallback(async (): Promise<void> => {
    invalidateRefreshMe();
    try {
      const csrf = typeof document !== "undefined" ? readCookie("__Host-csrf") : "";
      await fetch("/auth/logout", {
        method: "POST",
        headers: { "X-CSRF-Token": csrf },
      });
    } catch {
      // Continue predictable local session reset even when logout network call fails.
    }
    invalidateRefreshMe();
    onSessionClearedRef.current();
    meRef.current = null;
    setMe(null);
    resetThreadCaches();
    setAuthMenuOpen(false);
    if (typeof window !== "undefined") {
      window.location.href = "/";
    }
  }, [invalidateRefreshMe, resetThreadCaches]);

  const handleToggleViewAs = useCallback(
    async (nextAction: "enter" | "exit"): Promise<void> => {
      invalidateRefreshMe();
      try {
        const csrf = typeof document !== "undefined" ? readCookie("__Host-csrf") : "";
        const path = nextAction === "enter" ? "/api/admin/view-as" : "/api/admin/view-as/exit";
        const res = await fetch(path, {
          method: "POST",
          headers: { "X-CSRF-Token": csrf },
        });
        if (res.ok) {
          await refreshMe();
        }
      } catch {
        // Ignore transient network errors to avoid unhandled rejections.
      }
    },
    [invalidateRefreshMe, refreshMe],
  );

  const handleWorkspaceThreadsLoaded = useCallback((loaded: readonly RecentPathSummary[]): void => {
    setWorkspaceThreads(loaded);
    setWorkspaceThreadsLoaded(true);
    setRecentPaths(loaded.slice(0, 8));
    setRecentPathsLoaded(true);
    recentThreadsRequestedRef.current = true;
  }, []);

  const handleAuthMenuOpenChange = useCallback(
    (nextOpen: boolean, invoker?: HTMLElement | null): void => {
      authReturnFocusRef.current = nextOpen ? (invoker ?? null) : null;
      setAuthMenuOpen(nextOpen);
      if (nextOpen && !providersLoadedRef.current) {
        void loadAuth();
      }
    },
    [loadAuth],
  );

  const handleExternalSignInClick = useCallback((): void => {
    handleAuthMenuOpenChange(true, captureActiveInvokerElement());
  }, [handleAuthMenuOpenChange]);

  return {
    health,
    providers,
    me,
    authMenuOpen,
    authReturnFocusRef,
    recentPaths,
    recentPathsLoaded,
    workspaceThreads,
    workspaceThreadsLoaded,
    checkHealth,
    handleLogout,
    handleToggleViewAs,
    handleAuthMenuOpenChange,
    handleExternalSignInClick,
    handleWorkspaceThreadsLoaded,
  };
}
