import type { CartridgeBundle } from "../../../shared/cartridge-schema.js";
import type { LearningMap as LearningMapModel, LearningNode } from "../../../shared/learning-map.js";
import {
  parseArray,
  parseBoolean,
  parseFiniteNumber,
  parseRecord,
  parseString,
} from "../../../shared/runtime-guards.js";
import type { WorkspaceModelItem } from "../../workspace-state.js";

export interface ThreadSummary {
  readonly id: string;
  readonly title: string;
  readonly mode: string;
  readonly lastActivityAt: number;
}

export interface WorkspaceViewProps {
  readonly starters: readonly CartridgeBundle[];
  readonly activeBundle: CartridgeBundle;
  readonly onSelectBundle: (bundle: CartridgeBundle) => void;
  readonly signedIn?: boolean;
  readonly initialThreadId?: string | null;
  readonly pendingTopic?: string | null;
  readonly onSignInClick?: () => void;
  readonly onClearLaunchState?: () => void;
  readonly initialThreads?: readonly ThreadSummary[];
  readonly threadsLoaded?: boolean;
  readonly onThreadsLoaded?: (threads: readonly ThreadSummary[]) => void;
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

export interface ThreadDetailData {
  readonly thread: { readonly id: string; readonly title: string };
  readonly messages: ReadonlyArray<{
    readonly id: string;
    readonly role: string;
    readonly contentText: string;
    readonly createdAt: number;
  }>;
}

export interface TurnResponseData {
  readonly title: string;
  readonly assistantMessage: {
    readonly id: string;
    readonly contentText: string;
    readonly createdAt: number;
  };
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

export function parseThreadDetail(value: unknown): ThreadDetailData | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const threadRec = parseRecord(rec["thread"]);
  if (threadRec === null) return null;
  const id = parseString(threadRec["id"]);
  const title = parseString(threadRec["title"]);
  const messages = parseThreadMessages(rec["messages"]);
  if (id === null || title === null || messages === null) return null;
  return { thread: { id, title }, messages };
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
  return { title, assistantMessage: { id, contentText, createdAt } };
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

export function nodeStroke(kind: LearningNode["kind"], status: LearningNode["status"]): string {
  if (kind === "goal") return "var(--sage)";
  if (kind === "detour") return "var(--amber)";
  if (kind === "branch") return "var(--teal)";
  if (status === "active") return "var(--amber)";
  if (kind === "start" || status === "covered") return "var(--accent)";
  return "var(--border-strong)";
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
  const depthStep = orientation === "LR" ? (hasEdgeLabels ? 265 : 190) : hasEdgeLabels ? 124 : 108;
  const laneStep = orientation === "LR" ? (hasEdgeLabels ? 104 : 86) : hasEdgeLabels ? 210 : 168;
  const laneSpan = Math.max(1, maxLane - minLane);

  for (const node of learningMap.nodes) {
    if (orientation === "LR") {
      coords.set(node.id, {
        x: 110 + node.depth * depthStep,
        y: 80 + (node.lane - minLane) * laneStep,
      });
    } else {
      coords.set(node.id, {
        x: 115 + (node.lane - minLane) * laneStep,
        y: 62 + node.depth * depthStep,
      });
    }
  }

  const canvasW =
    orientation === "LR"
      ? Math.max(680, (maxDepth + 1) * depthStep + 60)
      : Math.max(460, laneSpan * laneStep + 230);
  const canvasH =
    orientation === "LR"
      ? Math.max(260, laneSpan * laneStep + 160)
      : Math.max(380, (maxDepth + 1) * depthStep + 70);

  return { nodeCoords: coords, canvasW, canvasH };
}
