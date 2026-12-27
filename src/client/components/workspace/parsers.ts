import type { CartridgeBundle } from "../../../shared/cartridge-schema.js";
import type { DocIntelProviderId } from "../../../shared/doc-intel.js";
import type { LearningMap as LearningMapModel, LearningNode } from "../../../shared/learning-map.js";
import {
  parseArray,
  parseBoolean,
  parseFiniteNumber,
  parseLiteral,
  parseRecord,
  parseString,
} from "../../../shared/runtime-guards.js";
import type { PrismDecisionSummary, WorkspaceModelItem } from "../../workspace-state.js";
import type { WorkspacePrefetch } from "./workspace-prefetch.js";

export interface ThreadSummary {
  readonly id: string;
  readonly title: string;
  readonly mode: string;
  readonly lastActivityAt: number;
}

export interface WorkspaceViewProps {
  readonly starters: readonly CartridgeBundle[];
  readonly activeBundle: CartridgeBundle | null;
  readonly onSelectBundle: (bundle: CartridgeBundle) => void;
  readonly signedIn?: boolean;
  readonly initialThreadId?: string | null;
  readonly pendingTopic?: string | null;
  readonly onSignInClick?: () => void;
  readonly onClearLaunchState?: () => void;
  readonly initialThreads?: readonly ThreadSummary[];
  readonly threadsLoaded?: boolean;
  readonly onThreadsLoaded?: (threads: readonly ThreadSummary[]) => void;
  readonly startersLoading?: boolean;
  readonly starterError?: string | null;
  readonly onRetryStarters?: () => void;
  readonly workspacePrefetch?: WorkspacePrefetch | null;
}

export type Orientation = "LR" | "TD";

export const LAST_MODEL_STORAGE_KEY = "prismoar.lastModel";
export const SHOW_PROVISIONED_STORAGE_KEY = "prismoar.showProvisionedModels";
export const PAN_STEP_PX = 48;

export interface CreditsSummary {
  readonly percentUsed: number;
  readonly byokSaved: boolean;
}

export interface PrefillRequest {
  readonly text: string;
  readonly version: number;
}

export interface ThreadCompactionSummary {
  readonly id: string;
  readonly summaryMarkdown: string;
  readonly coveredMessageCount: number;
  readonly modelUsed: string;
  readonly createdAt: number;
}

export interface ThreadPagination {
  readonly hasMore: boolean;
  readonly nextBefore: string | null;
}

export interface ThreadDetailData {
  readonly thread: { readonly id: string; readonly title: string };
  readonly compaction?: ThreadCompactionSummary | null;
  readonly messages: ReadonlyArray<{
    readonly id: string;
    readonly role: string;
    readonly contentText: string;
    readonly createdAt: number;
  }>;
  readonly pagination?: ThreadPagination;
}

export interface TurnResponseData {
  readonly title: string;
  readonly assistantMessage: {
    readonly id: string;
    readonly contentText: string;
    readonly createdAt: number;
  };
  readonly decision?: PrismDecisionSummary | null;
}

export interface TranscriptSearchHit {
  readonly messageId: string;
  readonly snippet: string;
}

export function parseThreadSummary(value: unknown): ThreadSummary | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const title = parseString(rec["title"]);
  const mode = parseString(rec["mode"]);
  const lastActivityAt = parseFiniteNumber(rec["lastActivityAt"]);
  if (id === null || title === null || mode === null || lastActivityAt === null) return null;
  return { id, title, mode, lastActivityAt };
}

export const parseThreadSummaries = parseArray(parseThreadSummary);

function parseModelItem(value: unknown): WorkspaceModelItem | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  if (id === null) return null;
  const rawDisplayName = rec["displayName"];
  const rawContextLength = rec["contextLength"];
  let displayName: string | undefined;
  if (rawDisplayName !== undefined) {
    const parsedName = parseString(rawDisplayName);
    if (parsedName === null) return null;
    displayName = parsedName;
  }
  let contextLength: number | undefined;
  if (rawContextLength !== undefined) {
    const parsedCtx = parseFiniteNumber(rawContextLength);
    if (parsedCtx === null) return null;
    contextLength = parsedCtx;
  }
  return { id, displayName, contextLength };
}

const parseModelItems = parseArray(parseModelItem);

export function parseModelsResponse(
  value: unknown,
): { readonly models: readonly WorkspaceModelItem[] } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const models = parseModelItems(rec["models"]);
  if (models === null) return null;
  return { models };
}

export function parseCreditsSummary(value: unknown): CreditsSummary | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const percentUsed = parseFiniteNumber(rec["percentUsed"]);
  const byokSaved = parseBoolean(rec["byokSaved"]);
  if (percentUsed === null || byokSaved === null) return null;
  return { percentUsed, byokSaved };
}

function parseThreadMessage(
  value: unknown,
): {
  readonly id: string;
  readonly role: string;
  readonly contentText: string;
  readonly createdAt: number;
} | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const role = parseString(rec["role"]);
  const contentText = parseString(rec["contentText"]);
  const createdAt = parseFiniteNumber(rec["createdAt"]);
  if (id === null || role === null || contentText === null || createdAt === null) return null;
  return { id, role, contentText, createdAt };
}

const parseThreadMessages = parseArray(parseThreadMessage);

const parseDocProviderLiteral = parseLiteral<DocIntelProviderId>("sarvam", "azure");

export function parsePreferredDocProvider(value: unknown): DocIntelProviderId | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  return parseDocProviderLiteral(rec["docIntelProvider"]);
}

function parseThreadCompaction(value: unknown): ThreadCompactionSummary | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const summaryMarkdown =
    parseString(rec["summary_markdown"]) ?? parseString(rec["summaryMarkdown"]);
  const coveredMessageCount =
    parseFiniteNumber(rec["covered_message_count"]) ??
    parseFiniteNumber(rec["coveredMessageCount"]);
  const modelUsed = parseString(rec["model_used"]) ?? parseString(rec["modelUsed"]);
  const createdAt = parseFiniteNumber(rec["created_at"]) ?? parseFiniteNumber(rec["createdAt"]);
  if (
    id === null ||
    summaryMarkdown === null ||
    coveredMessageCount === null ||
    modelUsed === null ||
    createdAt === null
  ) {
    return null;
  }
  return { id, summaryMarkdown, coveredMessageCount, modelUsed, createdAt };
}

function parseThreadPagination(value: unknown): ThreadPagination | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const hasMore = parseBoolean(rec["hasMore"]);
  if (hasMore === null) return null;
  const rawNext = rec["nextBefore"];
  if (rawNext === null || rawNext === undefined) {
    return { hasMore, nextBefore: null };
  }
  const nextBefore = parseString(rawNext);
  if (nextBefore === null) return null;
  return { hasMore, nextBefore };
}

export function parseThreadDetail(value: unknown): ThreadDetailData | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const threadRec = parseRecord(rec["thread"]);
  if (threadRec === null) return null;
  const id = parseString(threadRec["id"]);
  const title = parseString(threadRec["title"]);
  const messages = parseThreadMessages(rec["messages"]);
  if (id === null || title === null || messages === null) return null;

  let compaction: ThreadCompactionSummary | null | undefined;
  const rawCompaction = rec["compaction"];
  if (rawCompaction === null) {
    compaction = null;
  } else if (rawCompaction !== undefined) {
    const parsedCompaction = parseThreadCompaction(rawCompaction);
    if (parsedCompaction !== null) {
      compaction = parsedCompaction;
    }
  }

  let pagination: ThreadPagination | undefined;
  if (rec["pagination"] !== undefined) {
    const parsedPagination = parseThreadPagination(rec["pagination"]);
    if (parsedPagination !== null) {
      pagination = parsedPagination;
    }
  }

  return {
    thread: { id, title },
    messages,
    ...(compaction !== undefined ? { compaction } : {}),
    ...(pagination !== undefined ? { pagination } : {}),
  };
}

function parsePrismDecision(value: unknown): PrismDecisionSummary | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const model = parseString(rec["model"]);
  const route = parseString(rec["route"]);
  const confidence = parseFiniteNumber(rec["confidence"]);
  const offTopicProb = parseFiniteNumber(rec["offTopicProb"]);
  if (
    model === null ||
    (route !== "on_topic" && route !== "detour" && route !== "clarify") ||
    confidence === null ||
    offTopicProb === null
  ) {
    return null;
  }
  return { model, route, confidence, offTopicProb };
}

export function parseTurnResponse(value: unknown): TurnResponseData | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const title = parseString(rec["title"]);
  const msgRec = parseRecord(rec["assistantMessage"]);
  if (title === null || msgRec === null) return null;
  const id = parseString(msgRec["id"]);
  const contentText = parseString(msgRec["contentText"]);
  const createdAt = parseFiniteNumber(msgRec["createdAt"]);
  if (id === null || contentText === null || createdAt === null) return null;
  const decision = rec["decision"] === undefined ? undefined : parsePrismDecision(rec["decision"]);
  return {
    title,
    assistantMessage: { id, contentText, createdAt },
    ...(decision !== undefined ? { decision } : {}),
  };
}

function parseTranscriptSearchHit(value: unknown): TranscriptSearchHit | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const messageId = parseString(rec["messageId"]);
  const snippet = parseString(rec["snippet"]);
  if (messageId === null || snippet === null) return null;
  return { messageId, snippet };
}

export const parseTranscriptSearchHits = parseArray(parseTranscriptSearchHit);

export interface ThreadUpdatedData {
  readonly id: string;
  readonly updated: boolean;
  readonly title?: string;
}

export function parseThreadUpdatedResult(value: unknown): ThreadUpdatedData | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const updated = parseBoolean(rec["updated"]);
  if (id === null || updated === null) return null;
  const rawTitle = rec["title"];
  if (rawTitle === undefined) {
    return { id, updated };
  }
  const title = parseString(rawTitle);
  if (title === null) return null;
  return { id, updated, title };
}

export interface ThreadDeletedData {
  readonly id: string;
  readonly deleted: boolean;
}

export function parseThreadDeletedResult(value: unknown): ThreadDeletedData | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const deleted = parseBoolean(rec["deleted"]);
  if (id === null || deleted === null) return null;
  return { id, deleted };
}

export interface ThreadImportData {
  readonly id: string;
  readonly deduplicated: boolean;
}

export function parseThreadImportResult(value: unknown): ThreadImportData | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const deduplicated = parseBoolean(rec["deduplicated"]);
  if (id === null || deduplicated === null) return null;
  return { id, deduplicated };
}

export type NormalizedImportResult =
  | { readonly ok: true; readonly payloadJson: string }
  | { readonly ok: false; readonly message: string };

const MAX_IMPORT_JSON_CHARS = 512_000;
const MAX_IMPORT_MESSAGES = 200;

/**
 * Validates and normalizes either PrismOar Export JSON (`topic`, `messages[].text`)
 * or API import JSON (`title`, `messages[].contentText`) into the payload expected
 * by `POST /api/threads/import-json`.
 */
export function normalizeThreadImportPayload(rawText: string): NormalizedImportResult {
  if (rawText.trim().length === 0 || rawText.length > MAX_IMPORT_JSON_CHARS) {
    return {
      ok: false,
      message: "Import JSON must be between 1 and 512000 characters.",
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, message: "Selected file is not valid JSON." };
  }
  const rec = parseRecord(parsed);
  if (rec === null) {
    return { ok: false, message: "Import JSON must contain a top-level object." };
  }
  const rawMessages = rec["messages"];
  if (!Array.isArray(rawMessages)) {
    return { ok: false, message: "Import JSON must include a messages array." };
  }

  const normalizedMessages: Array<{ readonly role: "user" | "assistant"; readonly contentText: string }> = [];
  for (const item of rawMessages) {
    const msgRec = parseRecord(item);
    if (msgRec === null) continue;
    const roleRaw = parseString(msgRec["role"]);
    if (roleRaw === "system") continue;
    const role: "user" | "assistant" = roleRaw === "assistant" ? "assistant" : "user";
    const contentText =
      parseString(msgRec["contentText"]) ?? parseString(msgRec["text"]) ?? "";
    if (contentText.trim().length > 0) {
      normalizedMessages.push({
        role,
        contentText: contentText.slice(0, 16_000),
      });
    }
  }

  if (normalizedMessages.length === 0 || normalizedMessages.length > MAX_IMPORT_MESSAGES) {
    return {
      ok: false,
      message: `Import must contain between 1 and ${MAX_IMPORT_MESSAGES} user/assistant messages.`,
    };
  }

  const rawTitle = parseString(rec["title"]) ?? parseString(rec["topic"]) ?? "";
  const rawMode = parseString(rec["mode"]) ?? "guided_chat";
  const payloadJson = JSON.stringify({
    title: rawTitle.trim() || "Imported thread",
    mode: rawMode,
    messages: normalizedMessages,
  });

  if (payloadJson.length > MAX_IMPORT_JSON_CHARS) {
    return {
      ok: false,
      message: "Normalized import payload exceeds 512000 characters.",
    };
  }

  return { ok: true, payloadJson };
}

export function nodeStroke(kind: LearningNode["kind"], status: LearningNode["status"]): string {
  if (kind === "goal") return "var(--sage)";
  if (kind === "detour") return "var(--amber)";
  if (kind === "branch") return "var(--teal)";
  if (status === "active") return "var(--amber)";
  if (kind === "start" || status === "covered") return "var(--accent)";
  return "var(--border-control)";
}

export const MAP_NODE_WIDTH = 168;
export const MAP_NODE_HEIGHT = 56;
export const MAP_NODE_HALF_W = MAP_NODE_WIDTH / 2;
export const MAP_NODE_HALF_H = MAP_NODE_HEIGHT / 2;

export interface WrappedNodeLabel {
  readonly lines: readonly string[];
  readonly truncated: boolean;
}

/**
 * Wraps a learning-map node label into at most `maxLines` lines along word
 * boundaries, only appending an ellipsis if the label exceeds capacity.
 */
export function wrapNodeLabel(
  label: string,
  maxCharsPerLine = 20,
  maxLines = 2,
): WrappedNodeLabel {
  const clean = label.trim().replace(/\s+/g, " ");
  if (clean.length <= maxCharsPerLine) {
    return { lines: [clean], truncated: false };
  }
  const words = clean.split(" ");
  const lines: string[] = [];
  let current = "";
  let truncated = false;

  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? "";
    const candidate = current.length === 0 ? word : `${current} ${word}`;
    if (candidate.length <= maxCharsPerLine) {
      current = candidate;
      continue;
    }
    if (current.length > 0) {
      lines.push(current);
      if (lines.length === maxLines) {
        truncated = true;
        break;
      }
      current = word;
    } else {
      lines.push(`${word.slice(0, maxCharsPerLine - 1)}-`);
      if (lines.length === maxLines) {
        truncated = true;
        break;
      }
      current = word.slice(maxCharsPerLine - 1);
    }
  }

  if (!truncated && current.length > 0) {
    if (lines.length < maxLines) {
      if (current.length > maxCharsPerLine) {
        lines.push(`${current.slice(0, maxCharsPerLine - 3)}...`);
        truncated = true;
      } else {
        lines.push(current);
      }
    } else {
      truncated = true;
    }
  }

  if (truncated && lines.length > 0) {
    const lastIdx = lines.length - 1;
    const last = lines[lastIdx] ?? "";
    lines[lastIdx] =
      last.length > maxCharsPerLine - 3
        ? `${last.slice(0, Math.max(1, maxCharsPerLine - 3)).trimEnd()}...`
        : `${last.trimEnd()}...`;
  }

  return { lines, truncated };
}

export interface MapLayoutResult {
  readonly nodeCoords: ReadonlyMap<string, { readonly x: number; readonly y: number }>;
  readonly canvasW: number;
  readonly canvasH: number;
}

export function computeMapLayout(
  learningMap: LearningMapModel,
  orientation: Orientation,
): MapLayoutResult {
  const coords = new Map<string, { readonly x: number; readonly y: number }>();
  let maxDepth = 0;
  let minLane = 0;
  let maxLane = 0;
  for (const node of learningMap.nodes) {
    if (node.depth > maxDepth) maxDepth = node.depth;
    if (node.lane < minLane) minLane = node.lane;
    if (node.lane > maxLane) maxLane = node.lane;
  }

  const hasEdgeLabels = learningMap.edges.some((e) => e.label !== undefined && e.label.length > 0);
  const depthStep = orientation === "LR" ? (hasEdgeLabels ? 376 : 230) : hasEdgeLabels ? 156 : 118;
  const laneStep = orientation === "LR" ? (hasEdgeLabels ? 132 : 100) : hasEdgeLabels ? 270 : 210;
  const laneSpan = Math.max(1, maxLane - minLane);

  for (const node of learningMap.nodes) {
    if (orientation === "LR") {
      coords.set(node.id, {
        x: 118 + node.depth * depthStep,
        y: 86 + (node.lane - minLane) * laneStep,
      });
    } else {
      coords.set(node.id, {
        x: 145 + (node.lane - minLane) * laneStep,
        y: 66 + node.depth * depthStep,
      });
    }
  }

  const canvasW =
    orientation === "LR"
      ? Math.max(760, (maxDepth + 1) * depthStep + 40)
      : Math.max(520, laneSpan * laneStep + 290);
  const canvasH =
    orientation === "LR"
      ? Math.max(240, laneSpan * laneStep + 168)
      : Math.max(380, (maxDepth + 1) * depthStep + 64);

  return { nodeCoords: coords, canvasW, canvasH };
}
