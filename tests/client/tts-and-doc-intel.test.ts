import { afterEach, describe, expect, it } from "vitest";
import {
  createDocIntelController,
  type DocIntelUiState,
} from "../../src/client/components/workspace/useDocIntel.js";
import {
  createTtsPlayerController,
  type TtsAudioLike,
  type TtsSnapshot,
} from "../../src/client/components/workspace/useTtsPlayer.js";
import {
  buildAzureDocHeaders,
  getSessionAzureDocConfig,
  setSessionAzureDocConfig,
} from "../../src/client/doc-intel-session.js";
import {
  DEFAULT_TTS_PREFERENCES,
  getTtsPreferences,
  setTtsPreferences,
  TTS_PREFS_STORAGE_KEY,
  voicePresetsForModel,
} from "../../src/client/tts-prefs.js";
import type { ApiResult } from "../../src/client/api.js";

function createMemoryStorage(shouldThrow = false): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      if (shouldThrow) throw new Error("Storage blocked");
      store.clear();
    },
    getItem(key: string) {
      if (shouldThrow) throw new Error("Storage blocked");
      return store.get(key) ?? null;
    },
    key(index: number) {
      if (shouldThrow) throw new Error("Storage blocked");
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      if (shouldThrow) throw new Error("Storage blocked");
      store.delete(key);
    },
    setItem(key: string, value: string) {
      if (shouldThrow) throw new Error("Storage blocked");
      store.set(key, value);
    },
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makePdfFile(name = "notes.pdf"): File {
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]);
  return new File([bytes], name, { type: "application/pdf" });
}

describe("tts-prefs storage helpers", () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  it("returns defaults on missing/malformed JSON, clamps pace, and persists cleanly", () => {
    const localStorage = createMemoryStorage();
    (globalThis as { window?: unknown }).window = { localStorage };

    expect(getTtsPreferences()).toEqual(DEFAULT_TTS_PREFERENCES);

    localStorage.setItem(TTS_PREFS_STORAGE_KEY, "{not-valid-json");
    expect(getTtsPreferences()).toEqual(DEFAULT_TTS_PREFERENCES);

    localStorage.setItem(TTS_PREFS_STORAGE_KEY, JSON.stringify(["unexpected"]));
    expect(getTtsPreferences()).toEqual(DEFAULT_TTS_PREFERENCES);

    for (const nonRecord of [null, 42, "bulbul:v3", true]) {
      localStorage.setItem(TTS_PREFS_STORAGE_KEY, JSON.stringify(nonRecord));
      expect(getTtsPreferences()).toEqual(DEFAULT_TTS_PREFERENCES);
    }

    localStorage.setItem(
      TTS_PREFS_STORAGE_KEY,
      JSON.stringify({
        model: "unknown-model",
        voice: 123,
        language: null,
        mode: "invalid-mode",
        pace: "fast",
      }),
    );
    expect(getTtsPreferences()).toEqual(DEFAULT_TTS_PREFERENCES);

    localStorage.setItem(
      TTS_PREFS_STORAGE_KEY,
      JSON.stringify({
        model: "bulbul:v3",
        voice: "  priya  ",
        language: " hi-IN ",
        mode: "full",
        pace: 9.5,
      }),
    );
    expect(getTtsPreferences()).toEqual({
      model: "bulbul:v3",
      voice: "priya",
      language: "hi-IN",
      mode: "full",
      pace: 2.0,
    });

    setTtsPreferences({
      model: "bulbul:v4-flash",
      voice: "shubh_enhi_ads",
      language: "en-IN",
      mode: "headings",
      pace: 0.2,
    });
    expect(getTtsPreferences().pace).toBe(0.5);
    expect(voicePresetsForModel("bulbul:v3").length).toBeGreaterThan(
      voicePresetsForModel("bulbul:v4-flash").length,
    );
  });

  it("recovers safely when localStorage throws", () => {
    const throwingStorage = createMemoryStorage(true);
    (globalThis as { window?: unknown }).window = { localStorage: throwingStorage };

    expect(getTtsPreferences()).toEqual(DEFAULT_TTS_PREFERENCES);
    expect(() => setTtsPreferences(DEFAULT_TTS_PREFERENCES)).not.toThrow();
  });
});

describe("doc-intel-session storage helpers", () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  it("trims credentials, omits incomplete Azure headers, and handles storage errors", () => {
    const sessionStorage = createMemoryStorage();
    (globalThis as { window?: unknown }).window = { sessionStorage };

    expect(getSessionAzureDocConfig()).toEqual({ endpoint: "", apiKey: "" });
    expect(buildAzureDocHeaders()).toEqual({});

    setSessionAzureDocConfig({ endpoint: " https://example.cognitiveservices.azure.com ", apiKey: "" });
    expect(buildAzureDocHeaders()).toEqual({});

    setSessionAzureDocConfig({
      endpoint: " https://example.cognitiveservices.azure.com ",
      apiKey: " secret-key-123 ",
    });
    expect(getSessionAzureDocConfig()).toEqual({
      endpoint: "https://example.cognitiveservices.azure.com",
      apiKey: "secret-key-123",
    });
    expect(buildAzureDocHeaders()).toEqual({
      "X-Azure-Doc-Endpoint": "https://example.cognitiveservices.azure.com",
      "X-Azure-Doc-Key": "secret-key-123",
    });

    setSessionAzureDocConfig({ endpoint: "", apiKey: "" });
    expect(buildAzureDocHeaders()).toEqual({});

    (globalThis as { window?: unknown }).window = { sessionStorage: createMemoryStorage(true) };
    expect(getSessionAzureDocConfig()).toEqual({ endpoint: "", apiKey: "" });
    expect(buildAzureDocHeaders()).toEqual({});
    expect(() =>
      setSessionAzureDocConfig({ endpoint: "https://x.test", apiKey: "k" }),
    ).not.toThrow();
  });
});

describe("useTtsPlayer controller abort and teardown races", () => {
  it("prevents synchronous onerror during stop() from overwriting idle state", async () => {
    let latest: TtsSnapshot = { activeMessageId: null, status: "idle", errorMessage: null };
    const revoked: string[] = [];

    const controller = createTtsPlayerController({
      fetchImpl: async () =>
        new Response(new Blob(["fake-audio"], { type: "audio/mpeg" }), {
          status: 200,
          headers: { "Content-Type": "audio/mpeg" },
        }),
      createObjectUrl: () => "blob:tts-1",
      revokeObjectUrl: (url) => revoked.push(url),
      createAudio: (url) => {
        let currentSrc = url;
        const audio: TtsAudioLike = {
          onended: null,
          onerror: null,
          get src() {
            return currentSrc;
          },
          set src(next: string) {
            currentSrc = next;
            if (next === "") {
              // Simulate a browser synchronously firing onerror when src is cleared.
              audio.onerror?.("media-cleared");
            }
          },
          pause() {},
          async play() {},
        };
        return audio;
      },
      getPrefs: () => DEFAULT_TTS_PREFERENCES,
      readCsrf: () => "csrf-1",
      getSessionKey: () => "",
      onStateChange: (next) => {
        latest = next;
      },
    });

    await controller.toggleSpeak("msg-1", "Hello world");
    expect(latest).toEqual({ activeMessageId: "msg-1", status: "playing", errorMessage: null });

    controller.stop();
    expect(latest).toEqual({ activeMessageId: null, status: "idle", errorMessage: null });
    expect(revoked).toEqual(["blob:tts-1"]);
  });

  it("ignores stale res.json() error and non-AbortError audio.play() rejection after rapid switch", async () => {
    let latest: TtsSnapshot = { activeMessageId: null, status: "idle", errorMessage: null };
    const jsonGate = createDeferred<unknown>();
    const playStarted = createDeferred<void>();
    const playRejectGate = createDeferred<void>();
    let fetchCount = 0;

    const controller = createTtsPlayerController({
      fetchImpl: async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return {
            ok: false,
            status: 500,
            headers: new Headers({ "Content-Type": "application/json" }),
            json: () => jsonGate.promise,
          } as unknown as Response;
        }
        return new Response(new Blob(["audio-2"], { type: "audio/mpeg" }), {
          status: 200,
          headers: { "Content-Type": "audio/mpeg" },
        });
      },
      createObjectUrl: () => `blob:tts-${fetchCount}`,
      revokeObjectUrl: () => {},
      createAudio: (url) => ({
        src: url,
        onended: null,
        onerror: null,
        pause() {},
        play: () => {
          if (fetchCount === 2) {
            playStarted.resolve();
            return playRejectGate.promise;
          }
          return Promise.resolve();
        },
      }),
      getPrefs: () => DEFAULT_TTS_PREFERENCES,
      readCsrf: () => "",
      getSessionKey: () => "",
      onStateChange: (next) => {
        latest = next;
      },
    });

    // Request 1 hangs on res.json() error parsing.
    const req1 = controller.toggleSpeak("msg-1", "First message");
    await Promise.resolve();

    // Switch to Request 2 while Request 1 is still awaiting res.json().
    const req2 = controller.toggleSpeak("msg-2", "Second message");
    jsonGate.resolve({
      success: false,
      statusCode: 500,
      responseCode: "TTS_FAILED",
      message: "Stale error",
      requestId: "req_1",
      timestamp: Date.now(),
      retryable: false,
      data: null,
    });
    await req1;
    // Request 1 must NOT overwrite Request 2's state.
    expect(latest.activeMessageId).toBe("msg-2");
    expect(latest.status).toBe("loading");

    // Wait until Request 2 is awaiting audio.play(), then switch to Request 3.
    await playStarted.promise;
    const req3 = controller.toggleSpeak("msg-3", "Third message");
    playRejectGate.reject(new DOMException("NotSupportedError", "NotSupportedError"));
    await req2;
    await req3;

    // Request 2's non-AbortError rejection must NOT tear down Request 3.
    expect(latest).toEqual({ activeMessageId: "msg-3", status: "playing", errorMessage: null });
  });

  it("omits language from POST /api/tts when languageOverride is empty string (TTS Auto) and falls back to saved preference only when undefined", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];

    const controller = createTtsPlayerController({
      fetchImpl: async (_input, init) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(new Blob(["audio"], { type: "audio/mpeg" }), {
          status: 200,
          headers: { "Content-Type": "audio/mpeg" },
        });
      },
      createObjectUrl: () => "blob:tts-lang",
      revokeObjectUrl: () => {},
      createAudio: (url) => ({
        src: url,
        onended: null,
        onerror: null,
        pause() {},
        async play() {},
      }),
      getPrefs: () => ({
        ...DEFAULT_TTS_PREFERENCES,
        language: "hi-IN",
      }),
      readCsrf: () => "csrf-1",
      getSessionKey: () => "",
      onStateChange: () => {},
    });

    // Explicit empty string override (TTS Auto) must omit language even though prefs.language is "hi-IN".
    await controller.toggleSpeak("msg-auto", "Hello world", "");
    expect(capturedBodies[0]).toBeDefined();
    expect("language" in (capturedBodies[0] ?? {})).toBe(false);

    // Omitting languageOverride (undefined) must fall back to saved preference "hi-IN".
    await controller.toggleSpeak("msg-default", "Hello world");
    expect(capturedBodies[1]?.language).toBe("hi-IN");

    // Explicit language override must be sent verbatim.
    await controller.toggleSpeak("msg-explicit", "Hello world", "ta-IN");
    expect(capturedBodies[2]?.language).toBe("ta-IN");
  });
});

describe("useDocIntel controller abortable backoff and generation guards", () => {
  it("settles poll backoff immediately on reset() and ignores non-AbortError from superseded job", async () => {
    let latest: DocIntelUiState = { kind: "idle" };
    let pollCalls = 0;
    let clearedTimers = 0;
    const secondPollGate = createDeferred<ApiResult<unknown>>();

    const controller = createDocIntelController({
      apiFetchImpl: (async (path: string) => {
        if (path === "/api/doc-intel/jobs") {
          pollCalls += 1;
          return {
            ok: true,
            status: 202,
            envelope: {
              success: true,
              statusCode: 202,
              responseCode: "OK",
              message: "Submitted",
              requestId: "req_sub",
              timestamp: Date.now(),
              retryable: false,
              data: {
                provider: "sarvam",
                jobId: `job_${pollCalls}`,
                language: "en-IN",
                status: "running",
                fileSizeBytes: 9,
                maxExtractedChars: 64_000,
              },
            },
          };
        }
        if (path.includes("job_1")) {
          return {
            ok: true,
            status: 200,
            envelope: {
              success: true,
              statusCode: 200,
              responseCode: "OK",
              message: "Running",
              requestId: "req_poll_1",
              timestamp: Date.now(),
              retryable: false,
              data: {
                provider: "sarvam",
                jobId: "job_1",
                status: "running",
              },
            },
          };
        }
        return secondPollGate.promise;
      }) as unknown as typeof import("../../src/client/api.js").apiFetch,
      buildAzureHeaders: () => ({}),
      trimPdfImpl: async (f) => ({
        file: f,
        originalPages: 1,
        keptPages: 1,
        trimmed: false,
      }),
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (id) => {
        clearedTimers += 1;
        clearTimeout(id);
      },
      onStateChange: (next) => {
        latest = next;
      },
    });

    // Job 1 submits, polls once ("running"), and enters the 2000ms backoff timer.
    const job1Promise = controller.submitFile(makePdfFile("first.pdf"), "en-IN", "sarvam");
    await new Promise((r) => setTimeout(r, 20));
    expect(latest.kind).toBe("polling");

    // Calling reset() during backoff must immediately settle job1Promise and clear the timer.
    controller.reset();
    await job1Promise;
    expect(clearedTimers).toBeGreaterThanOrEqual(1);
    expect(latest).toEqual({ kind: "idle" });

    // Job 2 hangs on poll, then reset() is called, then Job 2 rejects with a non-AbortError.
    const job2Promise = controller.submitFile(makePdfFile("second.pdf"), "en-IN", "sarvam");
    await new Promise((r) => setTimeout(r, 20));
    expect(latest.kind).toBe("polling");

    controller.reset();
    secondPollGate.reject(new TypeError("Socket closed after abort"));
    await job2Promise;

    // Stale non-AbortError catch must NOT overwrite the idle state.
    expect(latest).toEqual({ kind: "idle" });
  });
});
