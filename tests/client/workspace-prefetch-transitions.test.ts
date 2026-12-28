import type { MouseEvent } from "react";
import { describe, expect, it, vi } from "vitest";
import type { ThreadSummary } from "../../src/client/components/workspace/parsers.js";
import type { WorkspacePrefetch } from "../../src/client/components/workspace/workspace-prefetch.js";
import type { RouteTab } from "../../src/client/routes.js";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface ComponentHookState {
  readonly stateSlots: unknown[];
  readonly refSlots: Array<{ current: unknown }>;
  readonly callbackSlots: Array<{ fn: unknown; deps: readonly unknown[] }>;
  readonly effectSlots: Array<{
    deps: readonly unknown[] | undefined;
    cleanup: (() => void) | void;
  }>;
  readonly pendingEffects: Array<() => void>;
  stateIdx: number;
  refIdx: number;
  callbackIdx: number;
  effectIdx: number;
}

function createComponentState(): ComponentHookState {
  return {
    stateSlots: [],
    refSlots: [],
    callbackSlots: [],
    effectSlots: [],
    pendingEffects: [],
    stateIdx: 0,
    refIdx: 0,
    callbackIdx: 0,
    effectIdx: 0,
  };
}

/**
 * Multi-component hook harness that supports rendering a parent (`App`) and a
 * mounted child (`useWorkspaceBootstrap`) and flushing child effects BEFORE
 * parent effects in each commit — matching React's real commit order.
 */
function createMultiComponentHarness() {
  let active: ComponentHookState = createComponentState();

  return {
    createSlot: createComponentState,
    runRender<T>(slot: ComponentHookState, renderFn: () => T): T {
      active = slot;
      slot.stateIdx = 0;
      slot.refIdx = 0;
      slot.callbackIdx = 0;
      slot.effectIdx = 0;
      slot.pendingEffects.length = 0;
      return renderFn();
    },
    flushEffects(slot: ComponentHookState): void {
      while (slot.pendingEffects.length > 0) {
        const fn = slot.pendingEffects.shift();
        fn?.();
      }
    },
    cleanupSlot(slot: ComponentHookState): void {
      for (const eff of slot.effectSlots) {
        eff?.cleanup?.();
      }
      slot.effectSlots.length = 0;
      slot.stateSlots.length = 0;
      slot.refSlots.length = 0;
      slot.callbackSlots.length = 0;
      slot.pendingEffects.length = 0;
    },
    async mockReact(): Promise<void> {
      vi.doMock("react", async () => {
        const actual = await vi.importActual<typeof import("react")>("react");
        return {
          ...actual,
          useState: <T,>(initial: T | (() => T)) => {
            const slot = active;
            const idx = slot.stateIdx++;
            if (!(idx in slot.stateSlots)) {
              slot.stateSlots[idx] =
                typeof initial === "function" ? (initial as () => T)() : initial;
            }
            const setState = (next: T | ((prev: T) => T)) => {
              const prev = slot.stateSlots[idx] as T;
              slot.stateSlots[idx] =
                typeof next === "function" ? (next as (p: T) => T)(prev) : next;
            };
            return [slot.stateSlots[idx] as T, setState] as const;
          },
          useRef: <T,>(initial: T) => {
            const slot = active;
            const idx = slot.refIdx++;
            if (slot.refSlots[idx] === undefined) {
              slot.refSlots[idx] = { current: initial };
            }
            return slot.refSlots[idx] as { current: T };
          },
          useCallback: <T extends (...args: never[]) => unknown>(
            fn: T,
            deps: readonly unknown[],
          ): T => {
            const slot = active;
            const idx = slot.callbackIdx++;
            const prev = slot.callbackSlots[idx];
            if (
              prev !== undefined &&
              prev.deps.length === deps.length &&
              prev.deps.every((d, i) => Object.is(d, deps[i]))
            ) {
              return prev.fn as T;
            }
            slot.callbackSlots[idx] = { fn, deps: [...deps] };
            return fn;
          },
          useEffect: (effect: () => (() => void) | void, deps?: readonly unknown[]) => {
            const slot = active;
            const idx = slot.effectIdx++;
            const prev = slot.effectSlots[idx];
            const changed =
              prev === undefined ||
              deps === undefined ||
              prev.deps === undefined ||
              prev.deps.length !== deps.length ||
              deps.some((d, i) => !Object.is(d, prev.deps?.[i]));
            if (changed) {
              slot.pendingEffects.push(() => {
                prev?.cleanup?.();
                const cleanup = effect();
                slot.effectSlots[idx] = { deps: deps ? [...deps] : undefined, cleanup };
              });
            }
          },
        };
      });
    },
  };
}

interface TreeElement {
  readonly type?: unknown;
  readonly props?: Record<string, unknown>;
}

function findElement(
  node: unknown,
  predicate: (el: TreeElement) => boolean,
): TreeElement | null {
  if (node === null || node === undefined || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found !== null) return found;
    }
    return null;
  }
  const el = node as TreeElement;
  if (predicate(el)) {
    return el;
  }
  if (el.props !== undefined && "children" in el.props) {
    return findElement(el.props.children, predicate);
  }
  return null;
}

const TRACKED_BOOTSTRAP_PATHS = new Set([
  "/api/models",
  "/api/me/credits",
  "/api/me/preferences",
  "/api/threads",
]);

function makeEnvelope(data: unknown): Response {
  return new Response(
    JSON.stringify({
      success: true,
      statusCode: 200,
      responseCode: "OK",
      message: "ok",
      requestId: "req_test",
      timestamp: new Date().toISOString(),
      error: null,
      data,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

interface MockBrowserEnv {
  readonly setPathname: (pathname: string) => void;
  readonly dispatchPopState: (pathname: string) => void;
  readonly restore: () => void;
}

function installMockBrowser(initialPathname: string): MockBrowserEnv {
  const originalDocument = (globalThis as { document?: unknown }).document;
  const originalWindow = (globalThis as { window?: unknown }).window;
  const popstateListeners = new Set<() => void>();
  const locationObj = { href: initialPathname, pathname: initialPathname };

  (globalThis as { document?: unknown }).document = {
    cookie: "__Host-csrf=csrf-token-test",
    title: "",
    documentElement: {
      setAttribute: () => {},
    },
  };

  (globalThis as { window?: unknown }).window = {
    location: locationObj,
    history: {
      pushState: (_data: unknown, _unused: string, url?: string | URL | null) => {
        if (typeof url === "string") {
          locationObj.pathname = url;
          locationObj.href = url;
        }
      },
    },
    addEventListener: (type: string, listener: () => void) => {
      if (type === "popstate") {
        popstateListeners.add(listener);
      }
    },
    removeEventListener: (type: string, listener: () => void) => {
      if (type === "popstate") {
        popstateListeners.delete(listener);
      }
    },
    localStorage: {
      getItem: () => null,
      setItem: () => {},
    },
    sessionStorage: {
      getItem: () => null,
      setItem: () => {},
    },
  };

  return {
    setPathname(pathname: string) {
      locationObj.pathname = pathname;
      locationObj.href = pathname;
    },
    dispatchPopState(pathname: string) {
      locationObj.pathname = pathname;
      locationObj.href = pathname;
      for (const listener of popstateListeners) {
        listener();
      }
    },
    restore() {
      if (originalDocument === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        (globalThis as { document?: unknown }).document = originalDocument;
      }
      if (originalWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = originalWindow;
      }
    },
  };
}

function countByPath(urls: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const url of urls) {
    if (TRACKED_BOOTSTRAP_PATHS.has(url) || url.startsWith("/api/threads/")) {
      counts[url] = (counts[url] ?? 0) + 1;
    }
  }
  return counts;
}

describe("workspace prefetch transition timing and deduplication", () => {
  it("dispatches exactly 4 bootstrap requests on direct /workspace load with delayed /api/me, 3 on header return, <=3 on popstate, and 0 on View As User toggle", async () => {
    const harness = createMultiComponentHarness();
    const browser = installMockBrowser("/workspace");
    const originalFetch = globalThis.fetch;

    const fetchLog: Array<{ url: string; signal: AbortSignal | null }> = [];
    const meDeferred = createDeferred<Response>();
    let meCallCount = 0;
    let previewRole: "user" | null = null;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchLog.push({ url, signal: init?.signal ?? null });

      if (url === "/api/health") {
        return makeEnvelope({ status: "ok" });
      }
      if (url === "/auth/providers") {
        return makeEnvelope([{ id: "discord", displayName: "Discord", iconKey: "discord" }]);
      }
      if (url === "/api/me") {
        meCallCount += 1;
        if (meCallCount === 1) {
          return meDeferred.promise;
        }
        return makeEnvelope({
          user: { id: "u1", displayName: "Admin", avatarUrl: null },
          actualRole: "admin",
          effectiveRole: previewRole === "user" ? "user" : "admin",
          previewRole,
          features: { userAuditLogEnabled: true },
        });
      }
      if (url === "/api/admin/view-as") {
        previewRole = "user";
        return makeEnvelope({ previewRole: "user" });
      }
      if (url === "/api/admin/view-as/exit") {
        previewRole = null;
        return makeEnvelope({ previewRole: null });
      }
      if (url === "/api/models") {
        return makeEnvelope({
          models: [
            {
              id: "sarvam-105b",
              label: "Sarvam 105B",
              provider: "sarvam",
              pricing: { inputPerMillion: 0, outputPerMillion: 0 },
            },
          ],
        });
      }
      if (url === "/api/me/credits") {
        return makeEnvelope({ percentUsed: 12, byokSaved: false });
      }
      if (url === "/api/me/preferences") {
        return makeEnvelope({ docIntelProvider: "sarvam" });
      }
      if (url === "/api/threads") {
        return makeEnvelope([
          { id: "thr_1", title: "Alpha", mode: "learn", lastActivityAt: 1_700_000_000_000 },
        ]);
      }
      if (url === "/api/threads?limit=8") {
        return makeEnvelope([
          { id: "thr_1", title: "Alpha", mode: "learn", lastActivityAt: 1_700_000_000_000 },
        ]);
      }
      return makeEnvelope({});
    }) as typeof fetch;

    vi.resetModules();
    await harness.mockReact();
    vi.doMock("../../src/client/starters.js", () => ({
      fetchStarterBundles: async () => [],
      formatStarterLoadError: (err: unknown) => String(err),
    }));

    const appSlot = harness.createSlot();
    let workspaceSlot: ComponentHookState | null = null;

    try {
      const { App } = await import("../../src/client/App.js");
      const { AppHeader } = await import("../../src/client/app/AppHeader.js");
      const { useWorkspaceBootstrap } = await import(
        "../../src/client/components/workspace/useWorkspaceBootstrap.js"
      );

      const activeThreadIdRef = { current: null as string | null };
      const noopSetThreads = (_next: unknown) => {};
      const noopSetStr = (_next: string) => {};
      const noopSetMsgs = (_next: unknown) => {};
      const noopSetErr = (_next: string | null) => {};

      const commitApp = () => {
        const tree = harness.runRender(appSlot, () => App());
        const workspaceEl = findElement(
          tree,
          (el) => el.props !== undefined && "workspacePrefetch" in el.props,
        );

        if (workspaceEl !== null) {
          if (workspaceSlot === null) {
            workspaceSlot = harness.createSlot();
          }
          const props = workspaceEl.props as {
            readonly signedIn: boolean;
            readonly threadsLoaded: boolean;
            readonly onThreadsLoaded?: (threads: readonly ThreadSummary[]) => void;
            readonly workspacePrefetch: WorkspacePrefetch | null;
          };
          harness.runRender(workspaceSlot, () =>
            useWorkspaceBootstrap({
              signedIn: props.signedIn,
              activeBundle: null,
              usingStarterPreview: false,
              activeThreadIdRef,
              threadsLoaded: props.threadsLoaded,
              onThreadsLoaded: props.onThreadsLoaded,
              workspacePrefetch: props.workspacePrefetch,
              setThreads: noopSetThreads,
              setActiveTopicTitle: noopSetStr,
              setSelectedNodeId: noopSetStr,
              setSelectedFilePath: noopSetStr,
              setMessages: noopSetMsgs,
              setWorkspaceError: noopSetErr,
            }),
          );
          // React flushes child effects BEFORE parent effects in the same commit.
          harness.flushEffects(workspaceSlot);
        } else if (workspaceSlot !== null) {
          harness.cleanupSlot(workspaceSlot);
          workspaceSlot = null;
        }

        harness.flushEffects(appSlot);
        return tree;
      };

      const flushAsync = async () => {
        await new Promise((r) => setTimeout(r, 15));
      };

      // 1. Direct /workspace load while /api/me is still pending.
      commitApp();
      await flushAsync();
      expect(countByPath(fetchLog.map((c) => c.url))).toEqual({});

      // Resolve delayed /api/me -> should dispatch exactly 4 bootstrap calls (no parent-effect duplicate).
      meDeferred.resolve(
        makeEnvelope({
          user: { id: "u1", displayName: "Admin", avatarUrl: null },
          actualRole: "admin",
          effectiveRole: "admin",
          previewRole: null,
          features: { userAuditLogEnabled: true },
        }),
      );
      await flushAsync();
      let tree = commitApp();
      await flushAsync();
      // Re-commit after onThreadsLoaded updates workspaceThreadsLoaded to true.
      tree = commitApp();
      const wsAfterLoad = findElement(
        tree,
        (el) => el.props !== undefined && "workspacePrefetch" in el.props,
      );
      expect(wsAfterLoad?.props?.signedIn).toBe(true);
      expect(wsAfterLoad?.props?.threadsLoaded).toBe(true);

      expect(countByPath(fetchLog.map((c) => c.url))).toEqual({
        "/api/threads": 1,
        "/api/models": 1,
        "/api/me/credits": 1,
        "/api/me/preferences": 1,
      });

      // 2. Toggle View As User while already in /workspace -> must NOT create an unconsumed prefetch.
      fetchLog.length = 0;
      const headerEl = findElement(tree, (el) => el.type === AppHeader);
      expect(headerEl).not.toBeNull();
      const onToggleViewAs = headerEl?.props?.onToggleViewAs as (
        nextAction: "enter" | "exit",
      ) => void;
      onToggleViewAs("enter");
      await flushAsync();
      tree = commitApp();
      await flushAsync();
      expect(countByPath(fetchLog.map((c) => c.url))).toEqual({});

      // 3. Header navigation /workspace -> / -> /workspace when workspaceThreadsLoaded is true.
      fetchLog.length = 0;
      const onNavClick = findElement(tree, (el) => el.type === AppHeader)?.props?.onNavClick as (
        event: MouseEvent<HTMLAnchorElement>,
        next: RouteTab,
      ) => void;
      const mockPrimaryClick = {
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        preventDefault: () => {},
      } as unknown as MouseEvent<HTMLAnchorElement>;

      onNavClick(mockPrimaryClick, "overview");
      tree = commitApp();
      await flushAsync();

      const onNavClickOverview = findElement(tree, (el) => el.type === AppHeader)?.props
        ?.onNavClick as (event: MouseEvent<HTMLAnchorElement>, next: RouteTab) => void;
      onNavClickOverview(mockPrimaryClick, "workspace");
      tree = commitApp();
      await flushAsync();

      expect(countByPath(fetchLog.map((c) => c.url))).toEqual({
        "/api/models": 1,
        "/api/me/credits": 1,
        "/api/me/preferences": 1,
      });

      // 4. Browser popstate navigation /workspace -> / -> /workspace sends each endpoint at most once.
      fetchLog.length = 0;
      browser.dispatchPopState("/");
      commitApp();
      await flushAsync();

      browser.dispatchPopState("/workspace");
      commitApp();
      await flushAsync();

      expect(countByPath(fetchLog.map((c) => c.url))).toEqual({
        "/api/models": 1,
        "/api/me/credits": 1,
        "/api/me/preferences": 1,
      });
    } finally {
      if (workspaceSlot !== null) {
        harness.cleanupSlot(workspaceSlot);
      }
      harness.cleanupSlot(appSlot);
      globalThis.fetch = originalFetch;
      browser.restore();
      vi.doUnmock("react");
      vi.doUnmock("../../src/client/starters.js");
      vi.resetModules();
    }
  });

  it("avoids double-starting prefetch on landing handlers and cancels pending prefetch on leaving /workspace or null /api/me", async () => {
    const harness = createMultiComponentHarness();
    const browser = installMockBrowser("/");
    const originalFetch = globalThis.fetch;

    const fetchLog: Array<{ url: string; signal: AbortSignal | null }> = [];
    let meReturnNull = false;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchLog.push({ url, signal: init?.signal ?? null });

      if (url === "/api/health") return makeEnvelope({ status: "ok" });
      if (url === "/auth/providers") return makeEnvelope([]);
      if (url === "/api/me") {
        if (meReturnNull) {
          return new Response("Unauthorized", { status: 401 });
        }
        return makeEnvelope({
          user: { id: "u1", displayName: "User", avatarUrl: null },
          actualRole: "user",
          effectiveRole: "user",
          previewRole: null,
          features: { userAuditLogEnabled: true },
        });
      }
      if (url === "/api/threads?limit=8") {
        return makeEnvelope([
          { id: "thr_9", title: "Recent", mode: "learn", lastActivityAt: 1_700_000_000_000 },
        ]);
      }
      if (url === "/api/models") return makeEnvelope({ models: [] });
      if (url === "/api/me/credits") return makeEnvelope({ percentUsed: 0, byokSaved: false });
      if (url === "/api/me/preferences") return makeEnvelope({ docIntelProvider: "sarvam" });
      if (url === "/api/threads") return makeEnvelope([]);
      if (url === "/api/threads/thr_9") {
        return makeEnvelope({
          thread: { id: "thr_9", title: "Recent" },
          compaction: null,
          messages: [],
          pagination: { hasMore: false, nextBefore: null },
        });
      }
      return makeEnvelope({});
    }) as typeof fetch;

    vi.resetModules();
    await harness.mockReact();
    vi.doMock("../../src/client/starters.js", () => ({
      fetchStarterBundles: async () => [],
      formatStarterLoadError: (err: unknown) => String(err),
    }));

    const appSlot = harness.createSlot();

    try {
      const { App } = await import("../../src/client/App.js");
      const { AppHeader } = await import("../../src/client/app/AppHeader.js");
      const { BlueprintLanding } = await import("../../src/client/components/BlueprintLanding.js");

      const commitApp = () => {
        const tree = harness.runRender(appSlot, () => App());
        harness.flushEffects(appSlot);
        return tree;
      };

      const flushAsync = async () => {
        await new Promise((r) => setTimeout(r, 15));
      };

      // Initial render on "/" resolves /api/me.
      commitApp();
      await flushAsync();
      let tree = commitApp();
      await flushAsync();

      // Open a recent path from BlueprintLanding -> must prefetch once (including /api/threads/thr_9) without double-starting inside navigate("workspace").
      fetchLog.length = 0;
      const landingEl = findElement(tree, (el) => el.type === BlueprintLanding);
      expect(landingEl).not.toBeNull();
      expect(landingEl?.props?.signedIn).toBe(true);
      const onOpenRecentPath = landingEl?.props?.onOpenRecentPath as (threadId: string) => void;
      onOpenRecentPath("thr_9");
      tree = commitApp();

      expect(countByPath(fetchLog.map((c) => c.url))).toEqual({
        "/api/threads": 1,
        "/api/models": 1,
        "/api/me/credits": 1,
        "/api/me/preferences": 1,
        "/api/threads/thr_9": 1,
      });

      const pendingSignals = fetchLog
        .filter((entry) => entry.signal !== null)
        .map((entry) => entry.signal as AbortSignal);
      expect(pendingSignals.length).toBe(5);
      expect(pendingSignals.every((s) => !s.aborted)).toBe(true);

      // Leaving /workspace cancels the active prefetch signals cleanly.
      const headerEl = findElement(tree, (el) => el.type === AppHeader);
      const onNavClick = headerEl?.props?.onNavClick as (
        event: MouseEvent<HTMLAnchorElement>,
        next: RouteTab,
      ) => void;
      onNavClick(
        {
          button: 0,
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          preventDefault: () => {},
        } as unknown as MouseEvent<HTMLAnchorElement>,
        "overview",
      );
      commitApp();
      expect(pendingSignals.every((s) => s.aborted)).toBe(true);

      // Returning via handleStartCustomPath while signed in starts one prefetch; signing out cancels it.
      fetchLog.length = 0;
      tree = commitApp();
      const landingEl2 = findElement(tree, (el) => el.type === BlueprintLanding);
      expect(landingEl2?.props?.signedIn).toBe(true);
      const onStartCustomPath = landingEl2?.props?.onStartCustomPath as (
        topic: string,
        mode: "learn" | "debug" | "design",
      ) => void;
      onStartCustomPath("Raft consensus", "learn");
      tree = commitApp();

      expect(countByPath(fetchLog.map((c) => c.url))).toEqual({
        "/api/threads": 1,
        "/api/models": 1,
        "/api/me/credits": 1,
        "/api/me/preferences": 1,
      });
      const secondSignals = fetchLog
        .filter((entry) => entry.signal !== null)
        .map((entry) => entry.signal as AbortSignal);
      expect(secondSignals.every((s) => !s.aborted)).toBe(true);

      meReturnNull = true;
      const onLogout = findElement(tree, (el) => el.type === AppHeader)?.props?.onLogout as () => void;
      onLogout();
      await flushAsync();
      expect(secondSignals.every((s) => s.aborted)).toBe(true);
    } finally {
      harness.cleanupSlot(appSlot);
      globalThis.fetch = originalFetch;
      browser.restore();
      vi.doUnmock("react");
      vi.doUnmock("../../src/client/starters.js");
      vi.resetModules();
    }
  });
});
