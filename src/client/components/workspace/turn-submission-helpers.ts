import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { CartridgeBundle } from "../../../shared/cartridge-schema.js";
import type { LearningMap as LearningMapModel } from "../../../shared/learning-map.js";
import type { ReasoningEffort } from "../../../shared/reasoning.js";
import type { apiFetch } from "../../api.js";
import type { WorkspaceMessage, WorkspaceModelItem } from "../../workspace-state.js";
import type { ThreadSummary, TurnResponseData } from "./parsers.js";
import type { streamWorkspaceTurn } from "./turn-stream.js";

/**
 * Sentinel lock key used while a brand-new thread is being created via
 * `POST /api/threads` before a server thread ID exists.
 */
export const PENDING_THREAD_LOCK_KEY = "__pending_thread__";

/**
 * Isolated in-flight assistant reply rendered outside the committed `messages`
 * array so per-token SSE deltas do not invalidate learning-map or list memos.
 */
export interface StreamingReply {
  readonly id: string;
  readonly text: string;
  readonly createdAtMs: number;
}

export interface TurnSubmissionControllerDeps {
  readonly isMounted: () => boolean;
  readonly getSignedIn: () => boolean;
  readonly getActiveBundle: () => CartridgeBundle | null;
  readonly activeThreadIdRef: MutableRefObject<string | null>;
  readonly getActiveTopicTitle: () => string;
  readonly getLearningMap: () => LearningMapModel;
  readonly getModels: () => readonly WorkspaceModelItem[];
  readonly getSelectedModel: () => string;
  readonly getReasoningEffort?: () => ReasoningEffort;
  readonly getAttachmentContext?: () => string | null;
  readonly onConsumeAttachment?: () => void;
  readonly getSelectedNodeId: () => string;
  readonly setThreads: Dispatch<SetStateAction<readonly ThreadSummary[]>>;
  readonly setActiveThreadId: (next: string | null) => void;
  readonly setActiveTopicTitle: (next: string) => void;
  readonly setMessages: Dispatch<SetStateAction<readonly WorkspaceMessage[]>>;
  readonly setLastRequestId: (next: string | null) => void;
  readonly setExportStatus: (next: string | null) => void;
  readonly setWorkspaceError: (next: string | null) => void;
  readonly setStreamingReply: (next: StreamingReply | null) => void;
  readonly setStreamingMessageId: (next: string | null) => void;
  readonly setStreamStatusMessage: (next: string | null) => void;
  readonly onSendingThreadIdsChange: (next: ReadonlySet<string>) => void;
  readonly onRefreshCredits: () => void;
  readonly now?: () => number;
  readonly requestFrame?: (cb: () => void) => number;
  readonly cancelFrame?: (id: number) => void;
  readonly apiFetchImpl?: typeof apiFetch;
  readonly streamTurnImpl?: typeof streamWorkspaceTurn;
}

export interface TurnSubmissionController {
  readonly submitMessage: (trimmed: string) => Promise<boolean>;
  readonly abortThreadTurn: (threadId: string | null) => void;
  readonly abortAllTurns: () => void;
  readonly cancelPendingStreamFlush: () => void;
  readonly getSendingThreadIds: () => ReadonlySet<string>;
}

export interface TurnStreamPayload {
  readonly message: string;
  readonly model: string;
  readonly reasoningEffort?: Exclude<ReasoningEffort, "default"> | undefined;
  readonly attachmentContext?: string | undefined;
  readonly contextLength: number;
  readonly activeNodeContext: string;
}

export function isAbortLikeError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) {
    return true;
  }
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

export function buildTurnStreamPayload(params: {
  readonly message: string;
  readonly selectedModel: string;
  readonly reasoningEffort?: ReasoningEffort | undefined;
  readonly attachmentContext?: string | null | undefined;
  readonly models: readonly WorkspaceModelItem[];
  readonly selectedNodeId: string;
  readonly learningMap: LearningMapModel;
  readonly activeTopicTitle: string;
}): TurnStreamPayload {
  const chosenMeta = params.models.find((m) => m.id === params.selectedModel);
  const activeNode = params.learningMap.nodes.find((n) => n.id === params.selectedNodeId);
  const trimmedAttachment = params.attachmentContext?.trim() ?? "";
  return {
    message: params.message,
    model: params.selectedModel,
    ...(params.reasoningEffort !== undefined && params.reasoningEffort !== "default"
      ? { reasoningEffort: params.reasoningEffort }
      : {}),
    ...(trimmedAttachment.length > 0 ? { attachmentContext: trimmedAttachment } : {}),
    contextLength: chosenMeta?.contextLength ?? 128000,
    activeNodeContext: `${activeNode?.kind ?? "start"}: ${activeNode?.fullLabel ?? activeNode?.label ?? params.activeTopicTitle}`,
  };
}

export function buildLocalSignedOutMessages(
  trimmed: string,
  now: number,
): readonly WorkspaceMessage[] {
  return [
    { id: `u-${now}`, role: "user", text: trimmed, createdAtMs: now },
    {
      id: `s-${now + 1}`,
      role: "system",
      text: "Recorded locally. Sign in for live AI replies and automatic checkpoints.",
      createdAtMs: now + 1,
    },
  ];
}

export function reconcileCompletedTurnMessages(
  prev: readonly WorkspaceMessage[],
  reconciledUserId: string | null,
  data: TurnResponseData,
): readonly WorkspaceMessage[] {
  const assistant = data.assistantMessage;
  const decision = data.decision ?? null;
  const classifiedOffTopic =
    decision !== null
      ? decision.route === "detour" || decision.offTopicProb >= 0.65
      : undefined;
  const finalizedAssistant: WorkspaceMessage = {
    id: assistant.id,
    role: "assistant",
    text: assistant.contentText,
    createdAtMs: assistant.createdAt,
    ...(data.finishReason !== undefined ? { finishReason: data.finishReason } : {}),
    ...(decision !== null ? { prismDecision: decision } : {}),
  };
  const updatedUser =
    reconciledUserId !== null && classifiedOffTopic !== undefined
      ? prev.map((m) =>
          m.id === reconciledUserId ? { ...m, offTopic: classifiedOffTopic } : m,
        )
      : prev;
  const hasExisting = updatedUser.some((m) => m.id === finalizedAssistant.id);
  if (hasExisting) {
    return updatedUser.map((m) =>
      m.id === finalizedAssistant.id ? finalizedAssistant : m,
    );
  }
  return [...updatedUser, finalizedAssistant];
}
