import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import type { CartridgeBundle } from "../../../shared/cartridge-schema.js";
import type { DocIntelProviderId } from "../../../shared/doc-intel.js";
import {
  normalizeReasoningEffortForModel,
  type ReasoningEffort,
} from "../../../shared/reasoning.js";
import { apiFetch } from "../../api.js";
import {
  formatSubmitError,
  resolveModelsRefreshFailure,
  resolveSelectedModel,
  type WorkspaceMessage,
  type WorkspaceModelItem,
} from "../../workspace-state.js";
import {
  LAST_EFFORT_STORAGE_KEY,
  LAST_MODEL_STORAGE_KEY,
  parseCreditsSummary,
  parseModelsResponse,
  parsePreferredDocProvider,
  parseThreadSummaries,
  SHOW_PROVISIONED_STORAGE_KEY,
  type CreditsSummary,
  type ThreadSummary,
} from "./parsers.js";
import type { WorkspacePrefetch } from "./workspace-prefetch.js";

export function exportWorkspaceMapJson(params: {
  readonly topic: string;
  readonly orientation: string;
  readonly learningMap: unknown;
  readonly messages: readonly WorkspaceMessage[];
}): void {
  const payload = JSON.stringify(
    {
      exportedAt: new Date().toISOString(),
      topic: params.topic,
      orientation: params.orientation,
      learningMap: params.learningMap,
      messages: params.messages,
    },
    null,
    2,
  );
  const url = URL.createObjectURL(new Blob([payload], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "prismoar-map.json";
  link.click();
  URL.revokeObjectURL(url);
}

export function buildLaunchTopicMessage(pendingTopic: string, signedIn: boolean): WorkspaceMessage {
  return {
    id: `topic-${Date.now()}`,
    role: "system",
    text: signedIn
      ? `Ready to start "${pendingTopic}". Press Send to begin building your checkpoints.`
      : `Ready to start "${pendingTopic}". Guest mode records notes locally; sign in for live AI replies and automatic checkpoints.`,
    createdAtMs: Date.now(),
  };
}

export function buildNewThreadMessage(signedIn: boolean): WorkspaceMessage {
  return {
    id: `new-${Date.now()}`,
    role: "system",
    text: signedIn
      ? "Type what you want to learn below to start a new thread and build its map."
      : "Type what you want to learn below to record local notes, or sign in for live AI replies.",
    createdAtMs: Date.now(),
  };
}

export function buildWelcomeMessage(
  bundle: CartridgeBundle | null,
  signedIn: boolean,
): WorkspaceMessage {
  const title = bundle?.title ?? "your workspace";
  return {
    id: "init-1",
    role: "system",
    text:
      bundle === null
        ? signedIn
          ? "Workspace ready. Open a saved thread or send a message below to build checkpoints."
          : "Loading starter preview. Guest mode records notes locally; sign in for live AI replies."
        : signedIn
          ? `Ready to explore "${title}". Send a message below to build checkpoints from your start point toward your goal.`
          : `Previewing "${title}". Guest mode records notes locally; sign in for live AI replies and automatic checkpoints.`,
    createdAtMs: Date.now(),
  };
}

export interface UseWorkspaceBootstrapParams {
  readonly signedIn: boolean;
  readonly activeBundle: CartridgeBundle | null;
  readonly usingStarterPreview: boolean;
  readonly activeThreadIdRef: MutableRefObject<string | null>;
  readonly initialThreads?: readonly ThreadSummary[] | undefined;
  readonly threadsLoaded: boolean;
  readonly onThreadsLoaded?: ((threads: readonly ThreadSummary[]) => void) | undefined;
  readonly workspacePrefetch: WorkspacePrefetch | null;
  readonly setThreads: Dispatch<SetStateAction<readonly ThreadSummary[]>>;
  readonly setActiveTopicTitle: (next: string) => void;
  readonly setSelectedNodeId: (next: string) => void;
  readonly setSelectedFilePath: (next: string) => void;
  readonly setMessages: Dispatch<SetStateAction<readonly WorkspaceMessage[]>>;
  readonly setWorkspaceError: (next: string | null) => void;
}

export interface UseWorkspaceBootstrapResult {
  readonly models: readonly WorkspaceModelItem[];
  readonly selectedModel: string;
  readonly setSelectedModel: (next: string) => void;
  readonly reasoningEffort: ReasoningEffort;
  readonly setReasoningEffort: (next: ReasoningEffort) => void;
  readonly credits: CreditsSummary | null;
  readonly setCredits: (next: CreditsSummary | null) => void;
  readonly docIntelProvider: DocIntelProviderId;
}

/**
 * Decouples signed-in workspace metadata (/api/models, /api/me/credits,
 * /api/me/preferences) from thread hydration (/api/threads), reuses prefetched
 * promises from App.tsx without duplicate fetches, and syncs starter preview
 * metadata when activeBundle resolves after mount.
 */
export function useWorkspaceBootstrap({
  signedIn,
  activeBundle,
  usingStarterPreview,
  activeThreadIdRef,
  initialThreads,
  threadsLoaded,
  onThreadsLoaded,
  workspacePrefetch,
  setThreads,
  setActiveTopicTitle,
  setSelectedNodeId,
  setSelectedFilePath,
  setMessages,
  setWorkspaceError,
}: UseWorkspaceBootstrapParams): UseWorkspaceBootstrapResult {
  const [models, setModels] = useState<readonly WorkspaceModelItem[]>([]);
  const [selectedModel, setSelectedModel] = useState<string>(() => {
    try {
      return window.localStorage.getItem(LAST_MODEL_STORAGE_KEY) ?? "sarvam-105b";
    } catch {
      return "sarvam-105b";
    }
  });
  const [reasoningEffort, setReasoningEffortState] = useState<ReasoningEffort>(() => {
    try {
      const savedModel = window.localStorage.getItem(LAST_MODEL_STORAGE_KEY) ?? "sarvam-105b";
      const savedEffort = window.localStorage.getItem(LAST_EFFORT_STORAGE_KEY);
      return normalizeReasoningEffortForModel(savedModel, savedEffort);
    } catch {
      return "default";
    }
  });
  const selectedModelRef = useRef<string>(selectedModel);
  selectedModelRef.current = selectedModel;
  const setReasoningEffort = (next: ReasoningEffort): void => {
    const normalized = normalizeReasoningEffortForModel(selectedModelRef.current, next);
    setReasoningEffortState(normalized);
    try {
      window.localStorage.setItem(LAST_EFFORT_STORAGE_KEY, normalized);
    } catch {
      // Ignore storage errors.
    }
  };
  useEffect(() => {
    setReasoningEffortState((prev) => normalizeReasoningEffortForModel(selectedModel, prev));
  }, [selectedModel]);
  const workspacePrefetchRef = useRef(workspacePrefetch);
  workspacePrefetchRef.current = workspacePrefetch;

  const [credits, setCredits] = useState<CreditsSummary | null>(null);
  const [docIntelProvider, setDocIntelProvider] = useState<DocIntelProviderId>("sarvam");

  // Populate threads from App.tsx only when local threads have not been hydrated yet.
  useEffect(() => {
    if (threadsLoaded && initialThreads !== undefined && initialThreads.length > 0) {
      setThreads((prev) => (prev.length === 0 ? initialThreads : prev));
    }
  }, [threadsLoaded, initialThreads, setThreads]);

  // Sync starter preview metadata when activeBundle finishes loading after mount.
  useEffect(() => {
    if (activeBundle === null || !usingStarterPreview || activeThreadIdRef.current !== null) {
      return;
    }
    setActiveTopicTitle(activeBundle.title);
    setSelectedNodeId(activeBundle.graph.nodes[0]?.id ?? "node-start");
    setSelectedFilePath(
      activeBundle.files.find((f) => f.path.endsWith(".md"))?.path ??
        activeBundle.files[0]?.path ??
        "",
    );
    setMessages((prev) =>
      prev.length <= 1 && prev.every((m) => m.role === "system")
        ? [buildWelcomeMessage(activeBundle, signedIn)]
        : prev,
    );
  }, [
    activeBundle,
    activeThreadIdRef,
    setActiveTopicTitle,
    setMessages,
    setSelectedFilePath,
    setSelectedNodeId,
    signedIn,
    usingStarterPreview,
  ]);

  // Decoupled signed-in metadata load: runs once per signed-in mount, independent of threadsLoaded.
  useEffect(() => {
    if (!signedIn) {
      setModels([]);
      setCredits(null);
      return;
    }
    let cancelled = false;
    async function loadSignedInMetadata(): Promise<void> {
      let includeProvisioned = false;
      try {
        includeProvisioned = window.localStorage.getItem(SHOW_PROVISIONED_STORAGE_KEY) === "true";
      } catch {
        includeProvisioned = false;
      }
      const modelsPath = includeProvisioned ? "/api/models?includeProvisioned=true" : "/api/models";
      const prefetch = workspacePrefetchRef.current;
      try {
        const [modRes, credRes, prefRes] = await Promise.all([
          prefetch?.consumeModels(parseModelsResponse) ?? apiFetch(modelsPath, parseModelsResponse),
          prefetch?.consumeCredits(parseCreditsSummary) ??
            apiFetch("/api/me/credits", parseCreditsSummary),
          prefetch?.consumePreferences(parsePreferredDocProvider) ??
            apiFetch("/api/me/preferences", parsePreferredDocProvider),
        ]);
        if (cancelled) return;
        if (modRes.ok && modRes.envelope?.data?.models) {
          const list = modRes.envelope.data.models;
          setModels(list);
          const resolved = resolveSelectedModel(selectedModelRef.current, list);
          setSelectedModel(resolved.selectedModel);
          if (resolved.shouldPersist) {
            try {
              window.localStorage.setItem(LAST_MODEL_STORAGE_KEY, resolved.selectedModel);
            } catch {
              // Ignore storage errors.
            }
          }
        } else {
          const failed = resolveModelsRefreshFailure(modRes.envelope?.message);
          setModels(failed.models);
          setSelectedModel(failed.selectedModel);
          setWorkspaceError(failed.errorMessage);
        }
        if (credRes.ok && credRes.envelope?.data) {
          setCredits(credRes.envelope.data);
        }
        if (prefRes.ok && prefRes.envelope?.data) {
          setDocIntelProvider(prefRes.envelope.data);
        }
      } catch (err: unknown) {
        if (cancelled) return;
        const failed = resolveModelsRefreshFailure(
          formatSubmitError(err, "Failed to load workspace data."),
        );
        setModels(failed.models);
        setSelectedModel(failed.selectedModel);
        setWorkspaceError(failed.errorMessage);
      }
    }
    void loadSignedInMetadata();
    return () => {
      cancelled = true;
    };
  }, [signedIn, setWorkspaceError]);

  // Separate thread hydration effect: runs only when signed in and threads are not yet loaded.
  useEffect(() => {
    if (!signedIn || threadsLoaded) {
      return;
    }
    let cancelled = false;
    async function loadThreads(): Promise<void> {
      try {
        const prefetch = workspacePrefetchRef.current;
        const thrRes =
          (await prefetch?.consumeThreads(parseThreadSummaries)) ??
          (await apiFetch("/api/threads", parseThreadSummaries));
        if (!cancelled && thrRes.ok && thrRes.envelope?.data) {
          setThreads(thrRes.envelope.data);
          onThreadsLoaded?.(thrRes.envelope.data);
        }
      } catch {
        // Leave thread sidebar empty if offline.
      }
    }
    void loadThreads();
    return () => {
      cancelled = true;
    };
  }, [signedIn, threadsLoaded, onThreadsLoaded, setThreads]);

  return {
    models,
    selectedModel,
    setSelectedModel,
    reasoningEffort,
    setReasoningEffort,
    credits,
    setCredits,
    docIntelProvider,
  };
}
