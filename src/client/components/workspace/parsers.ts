import type { CartridgeBundle } from "../../../shared/cartridge-schema.js";
import type { DocIntelProviderId } from "../../../shared/doc-intel.js";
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

export {
  normalizeThreadImportPayload,
  type NormalizedImportResult,
} from "./parsers-import.js";
export {
  computeMapLayout,
  MAP_NODE_HALF_H,
  MAP_NODE_HALF_W,
  MAP_NODE_HEIGHT,
  MAP_NODE_WIDTH,
  nodeStroke,
  wrapNodeLabel,
  type MapLayoutResult,
  type Orientation,
  type WrappedNodeLabel,
} from "./parsers-map-layout.js";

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

export const LAST_MODEL_STORAGE_KEY = "prismoar.lastModel";
export const LAST_EFFORT_STORAGE_KEY = "prismoar.lastReasoningEffort";
export const SHOW_PROVISIONED_STORAGE_KEY = "prismoar.showProvisionedModels";
export const ORIENTATION_STORAGE_KEY = "prismoar.mapOrientation";
export const PANE_SIZES_STORAGE_KEY = "prismoar.paneSizes";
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
  readonly finishReason?: string | undefined;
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
  const finishReasonRaw = parseString(rec["finishReason"]);
  const finishReason = finishReasonRaw !== null && finishReasonRaw.length > 0 ? finishReasonRaw : undefined;
  return {
    title,
    assistantMessage: { id, contentText, createdAt },
    ...(finishReason !== undefined ? { finishReason } : {}),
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
