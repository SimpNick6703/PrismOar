import { describe, expect, it, vi } from "vitest";
import { DEFAULT_VISIBLE_MESSAGES } from "../../src/client/components/workspace/ChatPane.js";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface HookHarness {
  readonly beginRender: () => void;
  readonly flushEffects: () => void;
  readonly cleanupAll: () => void;
  readonly mockReact: () => Promise<void>;
}

function createHookHarness(): HookHarness {
  const stateSlots: unknown[] = [];
  const refSlots: Array<{ current: unknown }> = [];
  const callbackSlots: Array<{ fn: unknown; deps: readonly unknown[] }> = [];
  const effectSlots: Array<{
    deps: readonly unknown[] | undefined;
    cleanup: (() => void) | void;
  }> = [];
  const pendingEffects: Array<() => void> = [];
  let stateIdx = 0;
  let refIdx = 0;
  let callbackIdx = 0;
  let effectIdx = 0;

  return {
    beginRender() {
      stateIdx = 0;
      refIdx = 0;
      callbackIdx = 0;
      effectIdx = 0;
      pendingEffects.length = 0;
    },
    flushEffects() {
      while (pendingEffects.length > 0) {
        const fn = pendingEffects.shift();
        fn?.();
      }
    },
    cleanupAll() {
      for (const slot of effectSlots) {
        slot?.cleanup?.();
      }
    },
    async mockReact() {
      vi.doMock("react", async () => {
        const actual = await vi.importActual<typeof import("react")>("react");
        return {
          ...actual,
          useState: <T,>(initial: T | (() => T)) => {
            const idx = stateIdx++;
            if (!(idx in stateSlots)) {
              stateSlots[idx] = typeof initial === "function" ? (initial as () => T)() : initial;
            }
            const setState = (next: T | ((prev: T) => T)) => {
              const prev = stateSlots[idx] as T;
              stateSlots[idx] = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
            };
            return [stateSlots[idx] as T, setState] as const;
          },
          useRef: <T,>(initial: T) => {
            const idx = refIdx++;
            if (refSlots[idx] === undefined) {
              refSlots[idx] = { current: initial };
            }
            return refSlots[idx] as { current: T };
          },
          useCallback: <T extends (...args: never[]) => unknown>(
            fn: T,
            deps: readonly unknown[],
          ): T => {
            const idx = callbackIdx++;
            const prev = callbackSlots[idx];
            if (
              prev !== undefined &&
              prev.deps.length === deps.length &&
              prev.deps.every((d, i) => Object.is(d, deps[i]))
            ) {
              return prev.fn as T;
            }
            callbackSlots[idx] = { fn, deps: [...deps] };
            return fn;
          },
          useEffect: (effect: () => (() => void) | void, deps?: readonly unknown[]) => {
            const idx = effectIdx++;
            const prev = effectSlots[idx];
            const changed =
              prev === undefined ||
              deps === undefined ||
              prev.deps === undefined ||
              prev.deps.length !== deps.length ||
              deps.some((d, i) => !Object.is(d, prev.deps?.[i]));
            if (changed) {
              pendingEffects.push(() => {
                prev?.cleanup?.();
                const cleanup = effect();
                effectSlots[idx] = { deps: deps ? [...deps] : undefined, cleanup };
              });
            }
          },
        };
      });
    },
  };
}

function findElement(
  node: unknown,
  predicate: (el: { type?: unknown; props?: Record<string, unknown> }) => boolean,
): { type?: unknown; props?: Record<string, unknown> } | null {
  if (node === null || node === undefined || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found !== null) return found;
    }
    return null;
  }
  const el = node as { type?: unknown; props?: Record<string, unknown> };
  if (predicate(el)) {
    return el;
  }
  if (el.props !== undefined && "children" in el.props) {
    return findElement(el.props.children, predicate);
  }
  return null;
}

describe("ChatComposer mid-stream draft preservation", () => {
  it("keeps text typed while sending is true and restores failed submission only when input is still empty", async () => {
    const harness = createHookHarness();
    vi.resetModules();
    await harness.mockReact();

    try {
      const { ChatComposer } = await import(
        "../../src/client/components/workspace/ChatComposer.js"
      );
      const ComposerRender = (
        ChatComposer as unknown as {
          readonly type: (props: {
            readonly sending: boolean;
            readonly prefillRequest: null;
            readonly onSubmitMessage: (trimmedText: string) => Promise<boolean>;
          }) => unknown;
        }
      ).type;

      const submitGate = createDeferred<boolean>();
      const submitted: string[] = [];
      const onSubmitMessage = (text: string): Promise<boolean> => {
        submitted.push(text);
        return submitGate.promise;
      };

      const renderComposer = (sending: boolean) => {
        harness.beginRender();
        const tree = ComposerRender({ sending, prefillRequest: null, onSubmitMessage });
        harness.flushEffects();
        return tree;
      };

      const getInputEl = (tree: unknown) => {
        const formField = findElement(tree, (el) => typeof el.props?.children === "function");
        const renderFn = formField?.props?.children as
          | ((args: { id: string }) => unknown)
          | undefined;
        return findElement(renderFn?.({ id: "msg-input" }), (el) => el.type === "input");
      };

      // Type initial prompt.
      let tree = renderComposer(false);
      let inputEl = getInputEl(tree);
      (inputEl?.props?.onChange as (e: { target: { value: string } }) => void)({
        target: { value: "Explain Raft consensus" },
      });

      // Submit while streaming begins.
      tree = renderComposer(false);
      const formEl = findElement(tree, (el) => el.type === "form");
      const submitPromise = (
        formEl?.props?.onSubmit as (e: { preventDefault: () => void }) => Promise<void>
      )({ preventDefault: () => {} });

      expect(submitted).toEqual(["Explain Raft consensus"]);

      // While sending is true, composer cleared immediately and user types a follow-up draft.
      tree = renderComposer(true);
      inputEl = getInputEl(tree);
      expect(inputEl?.props?.value).toBe("");
      (inputEl?.props?.onChange as (e: { target: { value: string } }) => void)({
        target: { value: "Follow-up draft typed during stream" },
      });

      // Active turn finishes (resolves true) -> follow-up draft MUST remain intact.
      submitGate.resolve(true);
      await submitPromise;
      tree = renderComposer(false);
      inputEl = getInputEl(tree);
      expect(inputEl?.props?.value).toBe("Follow-up draft typed during stream");

      // Now test failed submission when input stays empty -> restores failed prompt.
      const failGate1 = createDeferred<boolean>();
      const renderWithFail1 = (sending: boolean) => {
        harness.beginRender();
        const nextTree = ComposerRender({
          sending,
          prefillRequest: null,
          onSubmitMessage: () => failGate1.promise,
        });
        harness.flushEffects();
        return nextTree;
      };

      tree = renderWithFail1(false);
      const failForm1 = findElement(tree, (el) => el.type === "form");
      const failPromise1 = (
        failForm1?.props?.onSubmit as (e: { preventDefault: () => void }) => Promise<void>
      )({ preventDefault: () => {} });

      failGate1.resolve(false);
      await failPromise1;
      tree = renderWithFail1(false);
      expect(getInputEl(tree)?.props?.value).toBe("Follow-up draft typed during stream");

      // Test failed submission when user already typed a replacement draft -> does NOT overwrite.
      const failGate2 = createDeferred<boolean>();
      const renderWithFail2 = (sending: boolean) => {
        harness.beginRender();
        const nextTree = ComposerRender({
          sending,
          prefillRequest: null,
          onSubmitMessage: () => failGate2.promise,
        });
        harness.flushEffects();
        return nextTree;
      };
      tree = renderWithFail2(false);
      const failForm2 = findElement(tree, (el) => el.type === "form");
      const failPromise2 = (
        failForm2?.props?.onSubmit as (e: { preventDefault: () => void }) => Promise<void>
      )({ preventDefault: () => {} });

      tree = renderWithFail2(true);
      (getInputEl(tree)?.props?.onChange as (e: { target: { value: string } }) => void)({
        target: { value: "Replacement draft" },
      });
      failGate2.resolve(false);
      await failPromise2;
      tree = renderWithFail2(false);
      expect(getInputEl(tree)?.props?.value).toBe("Replacement draft");
    } finally {
      harness.cleanupAll();
      vi.doUnmock("react");
      vi.resetModules();
    }
  });
});

describe("ChatPane MessageList memoization and TTS Auto wiring", () => {
  it("keeps onToggleSpeak and onRevealEarlierLocal referentially stable across chatHeight, speechLanguage, lastRequestId, and sending changes and passes empty string for TTS Auto", async () => {
    const harness = createHookHarness();
    const toggleSpeakCalls: Array<{ id: string; text: string; lang: string | undefined }> = [];
    const stableToggleSpeak = async (
      messageId: string,
      text: string,
      language?: string,
    ): Promise<void> => {
      toggleSpeakCalls.push({ id: messageId, text, lang: language });
    };
    const stableStop = (): void => {};

    vi.resetModules();
    await harness.mockReact();
    vi.doMock("../../src/client/components/workspace/useTtsPlayer.js", () => ({
      useTtsPlayer: () => ({
        activeMessageId: null,
        status: "idle" as const,
        errorMessage: null,
        toggleSpeak: stableToggleSpeak,
        stop: stableStop,
      }),
    }));
    vi.doMock("../../src/client/tts-prefs.js", () => ({
      getTtsPreferences: () => ({
        model: "bulbul:v3",
        voice: "priya",
        language: "hi-IN",
        mode: "summary",
        pace: 1.0,
      }),
    }));

    try {
      const { ChatPane } = await import("../../src/client/components/workspace/ChatPane.js");
      const { MessageList } = await import("../../src/client/components/workspace/MessageList.js");

      expect((MessageList as unknown as { readonly $$typeof?: symbol }).$$typeof).toBe(
        Symbol.for("react.memo"),
      );

      const messages = [
        { id: "m1", role: "assistant" as const, text: "Hello", createdAtMs: 1_700_000_000_000 },
      ];
      const baseProps = {
        lastRequestId: "req-1",
        activeTopicTitle: "Topic",
        activeThreadId: "thr_1",
        signedIn: true,
        messages,
        sending: false,
        prefillRequest: null,
        onSubmitMessage: async () => true,
      };

      const renderPane = (overrides: Partial<typeof baseProps> = {}) => {
        harness.beginRender();
        const tree = ChatPane({ ...baseProps, ...overrides });
        harness.flushEffects();
        return tree;
      };

      const tree1 = renderPane();
      const ml1 = findElement(tree1, (el) => el.type === MessageList);
      expect(ml1).not.toBeNull();
      const onToggleSpeak1 = ml1?.props?.onToggleSpeak as (
        id: string,
        text: string,
      ) => Promise<void>;
      const onReveal1 = ml1?.props?.onRevealEarlierLocal as () => void;

      // Cycle chatHeight via button click.
      const heightBtn = findElement(
        tree1,
        (el) =>
          el.type === "button" &&
          typeof el.props?.["aria-label"] === "string" &&
          (el.props["aria-label"] as string).includes("cycle conversation height"),
      );
      (heightBtn?.props?.onClick as () => void)();

      // Switch speechLanguage to "" (TTS Auto).
      const langSelect = findElement(tree1, (el) => el.type === "select");
      (langSelect?.props?.onChange as (e: { target: { value: string } }) => void)({
        target: { value: "" },
      });

      // Re-render with updated chatHeight, speechLanguage, lastRequestId, and sending.
      const tree2 = renderPane({ lastRequestId: "req-2", sending: true });
      const ml2 = findElement(tree2, (el) => el.type === MessageList);
      expect(ml2?.props?.onToggleSpeak).toBe(onToggleSpeak1);
      expect(ml2?.props?.onRevealEarlierLocal).toBe(onReveal1);
      expect(ml2?.props?.visibleCount).toBe(DEFAULT_VISIBLE_MESSAGES);

      // Calling onToggleSpeak now must forward "" (NOT undefined) to toggleSpeak.
      await onToggleSpeak1("m1", "Hello");
      expect(toggleSpeakCalls).toEqual([{ id: "m1", text: "Hello", lang: "" }]);
    } finally {
      harness.cleanupAll();
      vi.doUnmock("react");
      vi.doUnmock("../../src/client/components/workspace/useTtsPlayer.js");
      vi.doUnmock("../../src/client/tts-prefs.js");
      vi.resetModules();
    }
  });
});

describe("App shell overview hydration, abort cleanup, inline Sign-In, and auth error handling", () => {
  it("separates overview preview from workspace thread hydration, aborts interrupted overview fetches, loads providers on inline Sign-In, and handles logout/view-as network rejections cleanly", async () => {
    const harness = createHookHarness();
    const fetchCalls: Array<{ url: string; signal?: AbortSignal | null }> = [];
    const overviewDeferred = createDeferred<Response>();
    let overviewCallCount = 0;
    let providersCallCount = 0;

    const originalFetch = globalThis.fetch;
    const originalDocument = (globalThis as { document?: unknown }).document;
    const originalWindow = (globalThis as { window?: unknown }).window;
    const originalHtmlElement = (globalThis as { HTMLElement?: unknown }).HTMLElement;

    class MockHtmlElement {}
    (globalThis as { HTMLElement?: unknown }).HTMLElement = MockHtmlElement;
    (globalThis as { document?: unknown }).document = {
      cookie: "__Host-csrf=csrf-tok",
      activeElement: null,
      body: new MockHtmlElement(),
    };
    (globalThis as { window?: unknown }).window = {
      location: { href: "/", pathname: "/" },
      sessionStorage: { getItem: () => null },
      localStorage: { getItem: () => null },
    };

    const envelope = (data: unknown) =>
      new Response(
        JSON.stringify({
          success: true,
          statusCode: 200,
          responseCode: "OK",
          message: "ok",
          requestId: "req_1",
          timestamp: new Date().toISOString(),
          error: null,
          data,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push({ url, signal: init?.signal ?? null });

      if (url === "/api/health") {
        return envelope({ status: "ok" });
      }
      if (url === "/api/me") {
        return envelope({
          user: {
            id: "u1",
            displayName: "Admin",
            avatarUrl: null,
          },
          actualRole: "admin",
          effectiveRole: "admin",
          previewRole: null,
          features: { userAuditLogEnabled: true },
        });
      }
      if (url === "/auth/providers") {
        providersCallCount += 1;
        if (providersCallCount === 1) {
          return new Response("error", { status: 503 });
        }
        return envelope([{ id: "discord", displayName: "Discord", iconKey: "discord" }]);
      }
      if (url === "/api/threads?limit=8") {
        overviewCallCount += 1;
        if (overviewCallCount === 1) {
          return overviewDeferred.promise;
        }
        return envelope(
          Array.from({ length: 8 }, (_, i) => ({
            id: `t_${i + 1}`,
            title: `Thread ${i + 1}`,
            mode: "learn",
            lastActivityAt: 1_700_000_000_000 + i,
          })),
        );
      }
      if (url === "/auth/logout" || url === "/api/admin/view-as") {
        throw new TypeError("Network offline");
      }
      return envelope({});
    }) as typeof fetch;

    vi.resetModules();
    await harness.mockReact();

    try {
      const { useAppSession } = await import("../../src/client/app/useAppSession.js");
      let sessionClearedCount = 0;

      const renderSession = (route: "overview" | "diff" | "workspace" | "privacy") => {
        harness.beginRender();
        const result = useAppSession({
          route,
          onSessionCleared: () => {
            sessionClearedCount += 1;
          },
        });
        harness.flushEffects();
        return result;
      };

      // Initial render on overview triggers /api/health, /api/me, /auth/providers (fails once).
      renderSession("overview");
      await new Promise((r) => setTimeout(r, 15));

      // Re-render on overview now that `me` is populated -> triggers /api/threads?limit=8.
      renderSession("overview");
      const firstOverviewCall = fetchCalls.find((c) => c.url === "/api/threads?limit=8");
      expect(firstOverviewCall).toBeDefined();
      expect(firstOverviewCall?.signal?.aborted).toBe(false);

      // Navigate away to "diff" BEFORE /api/threads?limit=8 resolves -> must abort and reset guard.
      renderSession("diff");
      expect(firstOverviewCall?.signal?.aborted).toBe(true);
      overviewDeferred.reject(new DOMException("Aborted", "AbortError"));
      await Promise.resolve();

      // Return to "overview" -> must retry /api/threads?limit=8 cleanly!
      renderSession("overview");
      await new Promise((r) => setTimeout(r, 15));
      expect(overviewCallCount).toBe(2);

      // Verify overview preview populated recentPaths/recentPathsLoaded, NOT workspaceThreadsLoaded.
      let session = renderSession("overview");
      expect(session.recentPaths).toHaveLength(8);
      expect(session.recentPathsLoaded).toBe(true);
      expect(session.workspaceThreadsLoaded).toBe(false);

      // Inline Sign-In action routes through handleAuthMenuOpenChange(true) and retries /auth/providers.
      session.handleExternalSignInClick();
      await new Promise((r) => setTimeout(r, 15));
      session = renderSession("overview");
      expect(session.authMenuOpen).toBe(true);
      expect(providersCallCount).toBe(2);
      expect(session.providers).toHaveLength(1);

      // Full workspace hydration updates both workspaceThreads (30) and recentPaths (8).
      const thirtyThreads = Array.from({ length: 30 }, (_, i) => ({
        id: `full_${i + 1}`,
        title: `Full ${i + 1}`,
        mode: "learn",
        lastActivityAt: 1_700_000_000_000 + i,
      }));
      session.handleWorkspaceThreadsLoaded(thirtyThreads);
      session = renderSession("workspace");
      expect(session.workspaceThreadsLoaded).toBe(true);
      expect(session.workspaceThreads).toHaveLength(30);
      expect(session.recentPaths).toHaveLength(8);

      // Network rejections in handleToggleViewAs and handleLogout resolve cleanly without throwing.
      await expect(session.handleToggleViewAs("enter")).resolves.toBeUndefined();
      await expect(session.handleLogout()).resolves.toBeUndefined();
      session = renderSession("overview");
      expect(session.me).toBeNull();
      expect(session.recentPaths).toEqual([]);
      expect(session.recentPathsLoaded).toBe(false);
      expect(session.workspaceThreads).toEqual([]);
      expect(session.workspaceThreadsLoaded).toBe(false);
      expect(sessionClearedCount).toBeGreaterThanOrEqual(1);
    } finally {
      harness.cleanupAll();
      globalThis.fetch = originalFetch;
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
      if (originalHtmlElement === undefined) {
        delete (globalThis as { HTMLElement?: unknown }).HTMLElement;
      } else {
        (globalThis as { HTMLElement?: unknown }).HTMLElement = originalHtmlElement;
      }
      vi.doUnmock("react");
      vi.resetModules();
    }
  });

  it("keeps static legal routes zero-fetch on initial mount", async () => {
    const harness = createHookHarness();
    const fetchSpy = vi.fn();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    vi.resetModules();
    await harness.mockReact();

    try {
      const { useAppSession } = await import("../../src/client/app/useAppSession.js");
      harness.beginRender();
      const session = useAppSession({ route: "privacy", onSessionCleared: () => {} });
      harness.flushEffects();
      expect(session.health.status).toBe("idle");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      harness.cleanupAll();
      globalThis.fetch = originalFetch;
      vi.doUnmock("react");
      vi.resetModules();
    }
  });

  it("issues full /api/threads prefetch in useWorkspaceLaunch while workspaceThreadsLoaded is false and skips once true", async () => {
    const harness = createHookHarness();
    const prefetchCalls: Array<{ includeThreads: boolean; threadId?: string | null }> = [];
    const cancelledFlags: boolean[] = [];

    vi.resetModules();
    await harness.mockReact();
    vi.doMock("../../src/client/components/workspace/workspace-prefetch.js", () => ({
      createWorkspacePrefetch: (opts: {
        readonly includeThreads: boolean;
        readonly threadId?: string | null;
      }) => {
        const idx = prefetchCalls.length;
        prefetchCalls.push({ includeThreads: opts.includeThreads, threadId: opts.threadId ?? null });
        cancelledFlags[idx] = false;
        return {
          consumeThreads: () => null,
          consumeModels: () => null,
          consumeCredits: () => null,
          consumePreferences: () => null,
          consumeThreadDetail: () => null,
          cancel: () => {
            cancelledFlags[idx] = true;
          },
        };
      },
    }));
    vi.doMock("../../src/client/starters.js", () => ({
      fetchStarterBundles: async () => [],
      formatStarterLoadError: (err: unknown) => String(err),
    }));

    try {
      const { useWorkspaceLaunch } = await import("../../src/client/app/useWorkspaceLaunch.js");
      const navigated: string[] = [];

      const renderLaunch = (
        route: "overview" | "workspace",
        workspaceThreadsLoaded: boolean,
      ) => {
        harness.beginRender();
        const res = useWorkspaceLaunch({
          route,
          signedIn: true,
          workspaceThreadsLoaded,
          navigate: (next) => navigated.push(next),
        });
        harness.flushEffects();
        return res;
      };

      // User enters workspace from overview after overview preview loaded (workspaceThreadsLoaded is still false).
      const overviewLaunch = renderLaunch("overview", false);
      overviewLaunch.handleOpenRecentPath("thr_9");
      expect(navigated).toEqual(["workspace"]);
      expect(prefetchCalls[0]).toEqual({ includeThreads: true, threadId: "thr_9" });

      // Once workspaceThreadsLoaded becomes true, subsequent launches omit /api/threads.
      const loadedLaunch = renderLaunch("overview", true);
      loadedLaunch.handleOpenRecentPath("thr_10");
      expect(prefetchCalls[1]).toEqual({ includeThreads: false, threadId: "thr_10" });
    } finally {
      harness.cleanupAll();
      vi.doUnmock("react");
      vi.doUnmock("../../src/client/components/workspace/workspace-prefetch.js");
      vi.doUnmock("../../src/client/starters.js");
      vi.resetModules();
    }
  });

  it("discards out-of-order checkHealth and refreshMe responses, invalidates in-flight refreshMe on View As and logout, and aborts on unmount", async () => {
    const harness = createHookHarness();
    const healthDeferreds: Array<ReturnType<typeof createDeferred<Response>>> = [];
    const healthSignals: Array<AbortSignal | null> = [];
    const meDeferreds: Array<ReturnType<typeof createDeferred<Response>>> = [];
    const meSignals: Array<AbortSignal | null> = [];

    const originalFetch = globalThis.fetch;
    const originalDocument = (globalThis as { document?: unknown }).document;
    const originalWindow = (globalThis as { window?: unknown }).window;

    (globalThis as { document?: unknown }).document = { cookie: "__Host-csrf=csrf-tok" };
    (globalThis as { window?: unknown }).window = {
      location: { href: "/", pathname: "/" },
      sessionStorage: { getItem: () => null },
      localStorage: { getItem: () => null },
    };

    const envelope = (data: unknown, requestId = "req_default") =>
      new Response(
        JSON.stringify({
          success: true,
          statusCode: 200,
          responseCode: "OK",
          message: "ok",
          requestId,
          timestamp: new Date().toISOString(),
          error: null,
          data,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/health") {
        const d = createDeferred<Response>();
        healthDeferreds.push(d);
        healthSignals.push(init?.signal ?? null);
        return d.promise;
      }
      if (url === "/api/me") {
        const d = createDeferred<Response>();
        meDeferreds.push(d);
        meSignals.push(init?.signal ?? null);
        return d.promise;
      }
      if (url === "/auth/providers") {
        return envelope([{ id: "discord", displayName: "Discord", iconKey: "discord" }]);
      }
      if (url === "/api/admin/view-as" || url === "/auth/logout") {
        return envelope({ ok: true });
      }
      return envelope([]);
    }) as typeof fetch;

    vi.resetModules();
    await harness.mockReact();

    try {
      const { useAppSession } = await import("../../src/client/app/useAppSession.js");
      const renderSession = () => {
        harness.beginRender();
        const res = useAppSession({ route: "diff", onSessionCleared: () => {} });
        harness.flushEffects();
        return res;
      };

      // Initial mount triggers health #1 and me #1.
      let session = renderSession();
      expect(healthDeferreds).toHaveLength(1);
      expect(meDeferreds).toHaveLength(1);

      // Trigger health #2 before health #1 settles; #1 must be aborted and ignored when it resolves later.
      const health2Promise = session.checkHealth();
      expect(healthDeferreds).toHaveLength(2);
      expect(healthSignals[0]?.aborted).toBe(true);
      expect(healthSignals[1]?.aborted).toBe(false);

      healthDeferreds[1]?.resolve(envelope({ status: "ok" }, "req_health_2"));
      await health2Promise;
      healthDeferreds[0]?.resolve(envelope({ status: "ok" }, "req_health_1_stale"));
      await new Promise((r) => setTimeout(r, 10));

      session = renderSession();
      expect(session.health.status).toBe("ok");
      expect(session.health.requestId).toBe("req_health_2");

      // Toggle View As while me #1 is still in flight -> me #1 must be aborted and ignored.
      const togglePromise = session.handleToggleViewAs("enter");
      expect(meSignals[0]?.aborted).toBe(true);
      await new Promise((r) => setTimeout(r, 10));
      expect(meDeferreds).toHaveLength(2);

      // Resolve me #2 (previewing user), then resolve stale me #1 (admin).
      meDeferreds[1]?.resolve(
        envelope({
          user: { id: "u1", displayName: "Admin", avatarUrl: null },
          actualRole: "admin",
          effectiveRole: "user",
          previewRole: "user",
          features: { userAuditLogEnabled: true },
        }),
      );
      await togglePromise;
      meDeferreds[0]?.resolve(
        envelope({
          user: { id: "u1", displayName: "Admin", avatarUrl: null },
          actualRole: "admin",
          effectiveRole: "admin",
          previewRole: null,
          features: { userAuditLogEnabled: true },
        }),
      );
      await new Promise((r) => setTimeout(r, 10));

      session = renderSession();
      expect(session.me?.effectiveRole).toBe("user");
      expect(session.me?.previewRole).toBe("user");

      // Start another refreshMe via handleToggleViewAs("exit"), then logout before it resolves.
      const toggleExitPromise = session.handleToggleViewAs("exit");
      await new Promise((r) => setTimeout(r, 10));
      expect(meDeferreds).toHaveLength(3);

      await session.handleLogout();
      expect(meSignals[2]?.aborted).toBe(true);

      // Even if me #3 resolves after logout, it must NOT restore `me`.
      meDeferreds[2]?.resolve(
        envelope({
          user: { id: "u1", displayName: "Admin", avatarUrl: null },
          actualRole: "admin",
          effectiveRole: "admin",
          previewRole: null,
          features: { userAuditLogEnabled: true },
        }),
      );
      await toggleExitPromise;
      await new Promise((r) => setTimeout(r, 10));

      session = renderSession();
      expect(session.me).toBeNull();

      // Start a new checkHealth and unmount -> controller must be aborted.
      const health3Promise = session.checkHealth();
      expect(healthSignals[2]?.aborted).toBe(false);
      harness.cleanupAll();
      expect(healthSignals[2]?.aborted).toBe(true);
      healthDeferreds[2]?.reject(new DOMException("Aborted", "AbortError"));
      await health3Promise;
    } finally {
      harness.cleanupAll();
      globalThis.fetch = originalFetch;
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
      vi.doUnmock("react");
      vi.resetModules();
    }
  });

  it("clears thread caches and invokes onSessionCleared when refreshMe encounters a non-abort network error", async () => {
    const harness = createHookHarness();
    let meCallCount = 0;

    const originalFetch = globalThis.fetch;
    const originalDocument = (globalThis as { document?: unknown }).document;
    const originalWindow = (globalThis as { window?: unknown }).window;

    (globalThis as { document?: unknown }).document = { cookie: "__Host-csrf=csrf-tok" };
    (globalThis as { window?: unknown }).window = {
      location: { href: "/", pathname: "/" },
      sessionStorage: { getItem: () => null },
      localStorage: { getItem: () => null },
    };

    const envelope = (data: unknown) =>
      new Response(
        JSON.stringify({
          success: true,
          statusCode: 200,
          responseCode: "OK",
          message: "ok",
          requestId: "req_net_1",
          timestamp: new Date().toISOString(),
          error: null,
          data,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/health") return envelope({ status: "ok" });
      if (url === "/auth/providers") return envelope([]);
      if (url === "/api/admin/view-as") return envelope({ ok: true });
      if (url === "/api/me") {
        meCallCount += 1;
        if (meCallCount === 1) {
          return envelope({
            user: { id: "u1", displayName: "Admin", avatarUrl: null },
            actualRole: "admin",
            effectiveRole: "admin",
            previewRole: null,
            features: { userAuditLogEnabled: true },
          });
        }
        throw new TypeError("Failed to fetch");
      }
      return envelope([]);
    }) as typeof fetch;

    vi.resetModules();
    await harness.mockReact();

    try {
      const { useAppSession } = await import("../../src/client/app/useAppSession.js");
      let sessionClearedCount = 0;
      const renderSession = () => {
        harness.beginRender();
        const res = useAppSession({
          route: "workspace",
          onSessionCleared: () => {
            sessionClearedCount += 1;
          },
        });
        harness.flushEffects();
        return res;
      };

      renderSession();
      await new Promise((r) => setTimeout(r, 15));

      let session = renderSession();
      expect(session.me?.user.id).toBe("u1");
      session.handleWorkspaceThreadsLoaded([
        { id: "t1", title: "Private thread", mode: "learn", lastActivityAt: 1_700_000_000_000 },
      ]);
      session = renderSession();
      expect(session.workspaceThreads).toHaveLength(1);
      expect(session.recentPaths).toHaveLength(1);
      expect(sessionClearedCount).toBe(0);

      // Trigger refreshMe via handleToggleViewAs("enter"); /api/me throws a network error.
      await session.handleToggleViewAs("enter");
      session = renderSession();
      expect(session.me).toBeNull();
      expect(session.recentPaths).toEqual([]);
      expect(session.recentPathsLoaded).toBe(false);
      expect(session.workspaceThreads).toEqual([]);
      expect(session.workspaceThreadsLoaded).toBe(false);
      expect(sessionClearedCount).toBe(1);
    } finally {
      harness.cleanupAll();
      globalThis.fetch = originalFetch;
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
      vi.doUnmock("react");
      vi.resetModules();
    }
  });

  it("retries loadWorkspaceViewModule after rejection, silences preload rejections, and cleans up starter loads and prefetch on unmount", async () => {
    const harness = createHookHarness();
    const startersDeferred = createDeferred<
      Array<{
        readonly id: string;
        readonly title: string;
        readonly mode: "guided_chat";
        readonly summary: string;
        readonly initialPrompt: string;
        readonly milestones: readonly string[];
      }>
    >();
    const cancelledFlags: boolean[] = [];
    let chunkImportAttempts = 0;

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    vi.resetModules();
    await harness.mockReact();
    vi.doMock("../../src/client/components/WorkspaceView.js", () => {
      chunkImportAttempts += 1;
      if (chunkImportAttempts === 1) {
        throw new Error("Chunk load failed");
      }
      return { WorkspaceView: () => null };
    });
    vi.doMock("../../src/client/components/workspace/workspace-prefetch.js", () => ({
      createWorkspacePrefetch: () => {
        const idx = cancelledFlags.length;
        cancelledFlags.push(false);
        return {
          consumeThreads: () => null,
          consumeModels: () => null,
          consumeCredits: () => null,
          consumePreferences: () => null,
          consumeThreadDetail: () => null,
          cancel: () => {
            cancelledFlags[idx] = true;
          },
        };
      },
    }));
    vi.doMock("../../src/client/starters.js", () => ({
      fetchStarterBundles: () => startersDeferred.promise,
      formatStarterLoadError: (err: unknown) => String(err),
    }));

    try {
      const { loadWorkspaceViewModule } = await import(
        "../../src/client/app/useWorkspaceLaunch.js"
      );

      // First load fails; cache must be cleared so the second load retries and succeeds.
      await expect(loadWorkspaceViewModule()).rejects.toThrow();
      const loadedMod = await loadWorkspaceViewModule();
      expect(loadedMod).toHaveProperty("WorkspaceView");
      expect(chunkImportAttempts).toBe(2);

      // Re-test fire-and-forget preload with a failing module import in a fresh module instance.
      vi.resetModules();
      await harness.mockReact();
      let failAlwaysAttempts = 0;
      vi.doMock("../../src/client/components/WorkspaceView.js", () => {
        failAlwaysAttempts += 1;
        throw new Error("Transient preload failure");
      });
      const freshLaunchMod = await import("../../src/client/app/useWorkspaceLaunch.js");

      harness.beginRender();
      const launch = freshLaunchMod.useWorkspaceLaunch({
        route: "workspace",
        signedIn: true,
        workspaceThreadsLoaded: false,
        navigate: () => {},
      });
      harness.flushEffects();
      launch.ensureWorkspacePrefetch();
      await new Promise((r) => setTimeout(r, 20));
      expect(failAlwaysAttempts).toBeGreaterThanOrEqual(1);
      expect(unhandled).toEqual([]);
      expect(cancelledFlags).toEqual([false]);

      // Unmount while on workspace: must cancel active prefetch and invalidate pending starter load.
      harness.cleanupAll();
      expect(cancelledFlags).toEqual([true]);

      startersDeferred.resolve([
        {
          id: "starter-1",
          title: "Starter 1",
          mode: "guided_chat",
          summary: "Summary",
          initialPrompt: "Prompt",
          milestones: [],
        },
      ]);
      await new Promise((r) => setTimeout(r, 15));

      // Re-read hook state slot 0 (starters) via a fresh render check? Better: verify starters remained empty.
      // Because cleanupAll invalidated starterLoadSeqRef, setStarters was never called.
      harness.beginRender();
      const afterUnmountState = freshLaunchMod.useWorkspaceLaunch({
        route: "workspace",
        signedIn: true,
        workspaceThreadsLoaded: false,
        navigate: () => {},
      });
      expect(afterUnmountState.starters).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      harness.cleanupAll();
      vi.doUnmock("react");
      vi.doUnmock("../../src/client/components/WorkspaceView.js");
      vi.doUnmock("../../src/client/components/workspace/workspace-prefetch.js");
      vi.doUnmock("../../src/client/starters.js");
      vi.resetModules();
    }
  });
});
