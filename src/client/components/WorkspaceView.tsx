import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactElement,
} from "react";
import type { CartridgeBundle } from "../../shared/cartridge-schema.js";
import { formatLocalDateTime } from "../../shared/format-time.js";
import {
  buildLearningMap,
  buildStarterLearningMap,
  type LearningMap as LearningMapModel,
  type LearningNode,
} from "../../shared/learning-map.js";
import {
  parseArray,
  parseBoolean,
  parseFiniteNumber,
  parseRecord,
  parseString,
} from "../../shared/runtime-guards.js";
import { apiFetch, getSessionByokKey } from "../api.js";
import {
  clampZoom,
  formatSubmitError,
  isMapNodeTarget,
  resolveModelsRefreshFailure,
  resolveSelectedModel,
  rollbackFailedMessage,
  type WorkspaceMessage,
  type WorkspaceModelItem,
} from "../workspace-state.js";
import { FormField } from "./FormField.js";
import { SafeMarkdown } from "./SafeMarkdown.js";

export interface ThreadSummary {
  readonly id: string;
  readonly title: string;
  readonly mode: string;
  readonly lastActivityAt: number;
}

interface WorkspaceViewProps {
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

type Orientation = "LR" | "TD";

const LAST_MODEL_STORAGE_KEY = "prismoar.lastModel";
const SHOW_PROVISIONED_STORAGE_KEY = "prismoar.showProvisionedModels";
const PAN_STEP_PX = 48;

interface CreditsSummary {
  readonly percentUsed: number;
  readonly byokSaved: boolean;
}

interface PrefillRequest {
  readonly text: string;
  readonly version: number;
}

interface ThreadDetailData {
  readonly thread: { readonly id: string; readonly title: string };
  readonly messages: ReadonlyArray<{
    readonly id: string;
    readonly role: string;
    readonly contentText: string;
    readonly createdAt: number;
  }>;
}

interface TurnResponseData {
  readonly title: string;
  readonly assistantMessage: {
    readonly id: string;
    readonly contentText: string;
    readonly createdAt: number;
  };
}

interface TranscriptSearchHit {
  readonly messageId: string;
  readonly snippet: string;
}

function parseThreadSummary(value: unknown): ThreadSummary | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const id = parseString(rec["id"]);
  const title = parseString(rec["title"]);
  const mode = parseString(rec["mode"]);
  const lastActivityAt = parseFiniteNumber(rec["lastActivityAt"]);
  if (id === null || title === null || mode === null || lastActivityAt === null) return null;
  return { id, title, mode, lastActivityAt };
}

const parseThreadSummaries = parseArray(parseThreadSummary);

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

function parseModelsResponse(value: unknown): { readonly models: readonly WorkspaceModelItem[] } | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const models = parseModelItems(rec["models"]);
  if (models === null) return null;
  return { models };
}

function parseCreditsSummary(value: unknown): CreditsSummary | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const percentUsed = parseFiniteNumber(rec["percentUsed"]);
  const byokSaved = parseBoolean(rec["byokSaved"]);
  if (percentUsed === null || byokSaved === null) return null;
  return { percentUsed, byokSaved };
}

function parseThreadMessage(
  value: unknown,
): { readonly id: string; readonly role: string; readonly contentText: string; readonly createdAt: number } | null {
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

function parseThreadDetail(value: unknown): ThreadDetailData | null {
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

function parseTurnResponse(value: unknown): TurnResponseData | null {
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

const parseTranscriptSearchHits = parseArray(parseTranscriptSearchHit);
function nodeStroke(kind: LearningNode["kind"], status: LearningNode["status"]): string {
  if (kind === "goal") return "var(--sage)";
  if (kind === "detour") return "var(--amber)";
  if (kind === "branch") return "var(--teal)";
  if (status === "active") return "var(--amber)";
  if (kind === "start" || status === "covered") return "var(--accent)";
  return "var(--border-strong)";
}

interface ChatComposerProps {
  readonly sending: boolean;
  readonly prefillRequest: PrefillRequest | null;
  readonly onSubmitMessage: (trimmedText: string) => Promise<boolean>;
}

const ChatComposer = memo(function ChatComposer({
  sending,
  prefillRequest,
  onSubmitMessage,
}: ChatComposerProps): ReactElement {
  const [input, setInput] = useState("");

  useEffect(() => {
    if (prefillRequest !== null) {
      setInput(prefillRequest.text);
    }
  }, [prefillRequest]);

  async function handleFormSubmit(e: FormEvent): Promise<void> {
    e.preventDefault();
    const trimmed = input.trim();
    if (trimmed.length === 0 || sending) {
      return;
    }
    const shouldClear = await onSubmitMessage(trimmed);
    if (shouldClear) {
      setInput("");
    }
  }

  return (
    <form className="compose-row" onSubmit={(e) => void handleFormSubmit(e)}>
      <FormField label="Conversation message" visuallyHidden>
        {({ id }) => (
          <input
            id={id}
            type="text"
            className="text-input"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Ask a question or explore a checkpoint..."
          />
        )}
      </FormField>
      <button type="submit" className="btn btn-primary" disabled={sending}>
        {sending ? "..." : "Send"}
      </button>
    </form>
  );
});

interface TranscriptSearchFormProps {
  readonly onSearch: (query: string) => Promise<void>;
}

const TranscriptSearchForm = memo(function TranscriptSearchForm({
  onSearch,
}: TranscriptSearchFormProps): ReactElement {
  const [searchQuery, setSearchQuery] = useState("");

  function handleFormSubmit(e: FormEvent): void {
    e.preventDefault();
    void onSearch(searchQuery);
  }

  return (
    <form className="compose-row" onSubmit={handleFormSubmit}>
      <input
        type="text"
        className="text-input"
        value={searchQuery}
        onChange={(e) => setSearchQuery(e.target.value)}
        placeholder="Search..."
        aria-label="Search transcript"
      />
      <button type="submit" className="btn btn-sm">
        Go
      </button>
    </form>
  );
});

interface MessageListProps {
  readonly messages: readonly WorkspaceMessage[];
}

const MessageList = memo(function MessageList({ messages }: MessageListProps): ReactElement {
  return (
    <div className="msg-list ws-msg-scroll">
      {messages.map((msg) => (
        <div key={msg.id} className={`msg-item ${msg.role}`}>
          <div className="msg-meta">
            <span>{msg.role === "user" ? "you" : "prismoar"}</span>
            <span>{formatLocalDateTime(msg.createdAtMs)}</span>
          </div>
          {msg.role === "assistant" ? <SafeMarkdown text={msg.text} /> : <div>{msg.text}</div>}
        </div>
      ))}
    </div>
  );
});

interface LearningMapSvgContentProps {
  readonly learningMap: LearningMapModel;
  readonly nodeCoords: ReadonlyMap<string, { readonly x: number; readonly y: number }>;
  readonly orientation: Orientation;
  readonly selectedNodeId: string;
  readonly onSelectNode: (nodeId: string) => void;
}

const LearningMapSvgContent = memo(function LearningMapSvgContent({
  learningMap,
  nodeCoords,
  orientation,
  selectedNodeId,
  onSelectNode,
}: LearningMapSvgContentProps): ReactElement {
  const mapId = useId();
  return (
    <>
      {learningMap.edges.map((edge) => {
        const from = nodeCoords.get(edge.src);
        const to = nodeCoords.get(edge.dst);
        if (from === undefined || to === undefined) {
          return null;
        }
        const isDotted = edge.style === "dotted";
        const x1 = orientation === "LR" ? from.x + 68 : from.x;
        const y1 = orientation === "LR" ? from.y : from.y + 24;
        const x2 = orientation === "LR" ? to.x - 68 : to.x;
        const y2 = orientation === "LR" ? to.y : to.y - 24;
        const d =
          orientation === "LR"
            ? `M ${x1} ${y1} C ${(x1 + x2) / 2} ${y1}, ${(x1 + x2) / 2} ${y2}, ${x2} ${y2}`
            : `M ${x1} ${y1} C ${x1} ${(y1 + y2) / 2}, ${x2} ${(y1 + y2) / 2}, ${x2} ${y2}`;

        return (
          <g key={edge.id}>
            <path
              d={d}
              fill="none"
              stroke={isDotted ? "var(--amber)" : "var(--accent)"}
              strokeWidth={isDotted ? 1.7 : 2.1}
              strokeDasharray={isDotted ? "5 5" : undefined}
              markerEnd="url(#map-arrow)"
            />
            {edge.label && (
              <text
                x={(from.x + to.x) / 2}
                y={(from.y + to.y) / 2 - 6}
                textAnchor="middle"
                fill="var(--text-dim)"
                fontSize="9"
                fontFamily="monospace"
              >
                {edge.label}
              </text>
            )}
          </g>
        );
      })}

      {learningMap.nodes.map((node) => {
        const pos = nodeCoords.get(node.id);
        if (pos === undefined) {
          return null;
        }
        const selected = node.id === selectedNodeId;
        const labelId = `${mapId}-${node.id}-label`;
        const kindId = `${mapId}-${node.id}-kind`;
        const truncated = node.label.length > 20;
        return (
          <g
            key={node.id}
            data-map-node="true"
            role="button"
            tabIndex={0}
            aria-pressed={selected}
            aria-labelledby={`${labelId} ${kindId}`}
            onClick={() => onSelectNode(node.id)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onSelectNode(node.id);
              }
            }}
            className="ws-map-node"
          >
            {truncated && <title>{node.label}</title>}
            <rect
              x={pos.x - 68}
              y={pos.y - 24}
              width={136}
              height={48}
              rx={node.kind === "start" || node.kind === "goal" ? 24 : 8}
              fill={
                node.kind === "goal"
                  ? "var(--add-soft)"
                  : node.kind === "detour"
                    ? "var(--change-soft)"
                    : selected
                      ? "var(--accent-soft)"
                      : "var(--bg-inset)"
              }
              stroke={nodeStroke(node.kind, node.status)}
              strokeWidth={selected ? 2.4 : 1.5}
            />
            <text
              id={labelId}
              x={pos.x}
              y={pos.y - 2}
              textAnchor="middle"
              fill="var(--text)"
              fontSize="10.5"
              fontWeight="600"
            >
              {truncated ? `${node.label.slice(0, 18)}...` : node.label}
            </text>
            <text
              id={kindId}
              x={pos.x}
              y={pos.y + 13}
              textAnchor="middle"
              fill="var(--text-muted)"
              fontSize="8.5"
              fontFamily="monospace"
            >
              {node.kind}
            </text>
          </g>
        );
      })}
    </>
  );
});

interface LearningMapCanvasProps {
  readonly orientation: Orientation;
  readonly activeTopicTitle: string;
  readonly learningMap: LearningMapModel;
  readonly nodeCoords: ReadonlyMap<string, { readonly x: number; readonly y: number }>;
  readonly canvasW: number;
  readonly canvasH: number;
  readonly selectedNodeId: string;
  readonly onSelectNode: (nodeId: string) => void;
  readonly viewResetKey: number;
}

const LearningMapCanvas = memo(function LearningMapCanvas({
  orientation,
  activeTopicTitle,
  learningMap,
  nodeCoords,
  canvasW,
  canvasH,
  selectedNodeId,
  onSelectNode,
  viewResetKey,
}: LearningMapCanvasProps): ReactElement {
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<{ readonly x: number; readonly y: number }>({ x: 0, y: 0 });
  const panViewportRef = useRef<HTMLDivElement | null>(null);
  const transformGroupRef = useRef<SVGGElement | null>(null);
  const zoomRef = useRef(1);
  const panRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const canvasSizeRef = useRef<{ w: number; h: number }>({ w: canvasW, h: canvasH });
  const dragRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    currentX: number;
    currentY: number;
  }>({ active: false, startX: 0, startY: 0, originX: 0, originY: 0, currentX: 0, currentY: 0 });

  zoomRef.current = zoom;
  panRef.current = { x: pan.x, y: pan.y };
  canvasSizeRef.current = { w: canvasW, h: canvasH };

  const formatMapTransform = useCallback((x: number, y: number, scale: number, w: number, h: number): string => {
    return `translate(${x + w / 2} ${y + h / 2}) scale(${scale}) translate(${-w / 2} ${-h / 2})`;
  }, []);

  const applyTransform = useCallback(
    (x: number, y: number, scale: number): void => {
      if (transformGroupRef.current !== null) {
        const { w, h } = canvasSizeRef.current;
        transformGroupRef.current.setAttribute("transform", formatMapTransform(x, y, scale, w, h));
      }
    },
    [formatMapTransform],
  );

  const resetLocalView = useCallback((): void => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
    zoomRef.current = 1;
    panRef.current = { x: 0, y: 0 };
    applyTransform(0, 0, 1);
  }, [applyTransform]);

  useEffect(() => {
    resetLocalView();
  }, [viewResetKey, resetLocalView]);

  useEffect(() => {
    const viewport = panViewportRef.current;
    if (viewport === null) {
      return;
    }
    const onWheel = (e: globalThis.WheelEvent): void => {
      e.preventDefault();
      setZoom((prev) => clampZoom(prev, e.deltaY));
    };
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      viewport.removeEventListener("wheel", onWheel);
    };
  }, []);

  function handlePointerDown(e: PointerEvent<HTMLDivElement>): void {
    if (isMapNodeTarget(e.target)) {
      return;
    }
    dragRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      originX: panRef.current.x,
      originY: panRef.current.y,
      currentX: panRef.current.x,
      currentY: panRef.current.y,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function handlePointerMove(e: PointerEvent<HTMLDivElement>): void {
    if (!dragRef.current.active) {
      return;
    }
    const nextX = dragRef.current.originX + (e.clientX - dragRef.current.startX);
    const nextY = dragRef.current.originY + (e.clientY - dragRef.current.startY);
    dragRef.current.currentX = nextX;
    dragRef.current.currentY = nextY;
    applyTransform(nextX, nextY, zoomRef.current);
  }

  function handlePointerEnd(e: PointerEvent<HTMLDivElement>): void {
    if (dragRef.current.active) {
      dragRef.current.active = false;
      const finalX = dragRef.current.currentX;
      const finalY = dragRef.current.currentY;
      panRef.current = { x: finalX, y: finalY };
      setPan({ x: finalX, y: finalY });
    }
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore if capture was already released.
    }
  }

  function panBy(dx: number, dy: number): void {
    setPan((prev) => {
      const next = { x: prev.x + dx, y: prev.y + dy };
      panRef.current = next;
      return next;
    });
  }

  function handleViewportKeyDown(e: KeyboardEvent<HTMLDivElement>): void {
    const target = e.target;
    if (
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement
    ) {
      return;
    }
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      panBy(PAN_STEP_PX, 0);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      panBy(-PAN_STEP_PX, 0);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      panBy(0, PAN_STEP_PX);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      panBy(0, -PAN_STEP_PX);
    }
  }

  return (
    <div className="panel ws-map-panel">
      <div className="panel-head">
        <strong>
          LEARNING MAP ({orientation}) · {activeTopicTitle}
        </strong>
        <div className="ws-toolbar-right">
          <button
            type="button"
            className="btn btn-sm"
            aria-label="Pan left"
            onClick={() => panBy(PAN_STEP_PX, 0)}
          >
            Left
          </button>
          <button
            type="button"
            className="btn btn-sm"
            aria-label="Pan up"
            onClick={() => panBy(0, PAN_STEP_PX)}
          >
            Up
          </button>
          <button
            type="button"
            className="btn btn-sm"
            aria-label="Pan down"
            onClick={() => panBy(0, -PAN_STEP_PX)}
          >
            Down
          </button>
          <button
            type="button"
            className="btn btn-sm"
            aria-label="Pan right"
            onClick={() => panBy(-PAN_STEP_PX, 0)}
          >
            Right
          </button>
          <button
            type="button"
            className="btn btn-sm"
            aria-label="Zoom out"
            onClick={() => setZoom((z) => Math.max(0.45, Number((z - 0.15).toFixed(2))))}
          >
            -
          </button>
          <span className="starter-meta">{Math.round(zoom * 100)}%</span>
          <button
            type="button"
            className="btn btn-sm"
            aria-label="Zoom in"
            onClick={() => setZoom((z) => Math.min(2.5, Number((z + 0.15).toFixed(2))))}
          >
            +
          </button>
          <button type="button" className="btn btn-sm" onClick={resetLocalView}>
            Reset
          </button>
        </div>
      </div>

      <div
        ref={panViewportRef}
        className="ws-pan-viewport"
        tabIndex={0}
        role="region"
        aria-label="Learning map viewport"
        onKeyDown={handleViewportKeyDown}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
      >
        <svg
          className="ws-pan-svg"
          viewBox={`0 0 ${canvasW} ${canvasH}`}
          role="group"
          aria-label="Interactive state-machine learning map"
        >
          <defs>
            <marker
              id="map-arrow"
              markerWidth="8"
              markerHeight="8"
              refX="7"
              refY="4"
              orient="auto"
            >
              <path d="M 0 0 L 8 4 L 0 8 z" fill="var(--text-dim)" />
            </marker>
          </defs>
          <g
            ref={transformGroupRef}
            transform={formatMapTransform(pan.x, pan.y, zoom, canvasW, canvasH)}
          >
            <LearningMapSvgContent
              learningMap={learningMap}
              nodeCoords={nodeCoords}
              orientation={orientation}
              selectedNodeId={selectedNodeId}
              onSelectNode={onSelectNode}
            />
          </g>
        </svg>
      </div>
      <div className="ws-map-footer">
        <span>
          Scroll to zoom · Drag, arrow keys, or buttons to pan · Solid = main path · Dotted = detour
          / next
        </span>
      </div>
    </div>
  );
});

/**
 * Interactive state-machine Learning Map + Chat Workspace:
 * - Dynamic LR (graph top / chat bottom) and TD (graph left / chat right) orientation
 * - Wheel zoom and click-drag pan across the live state-machine graph
 * - Collapsible left threads sidebar and collapsible chat panel
 * - Real topic-relevant Start -> Checkpoints -> Goal map with dotted detour branches
 * - Safe Markdown rendering for LLM responses
 */
export function WorkspaceView({
  starters,
  activeBundle,
  onSelectBundle,
  signedIn = false,
  initialThreadId = null,
  pendingTopic = null,
  onSignInClick,
  onClearLaunchState,
  initialThreads,
  threadsLoaded = false,
  onThreadsLoaded,
}: WorkspaceViewProps): ReactElement {
  const [orientation, setOrientation] = useState<Orientation>("LR");
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [chatCollapsed, setChatCollapsed] = useState(false);
  const [starterFilesOpen, setStarterFilesOpen] = useState(false);
  const [selectedFilePath, setSelectedFilePath] = useState<string>(
    () =>
      activeBundle.files.find((f) => f.path.endsWith(".md"))?.path ??
      activeBundle.files[0]?.path ??
      "",
  );
  const [usingStarterPreview, setUsingStarterPreview] = useState<boolean>(
    () => pendingTopic === null && initialThreadId === null,
  );
  const [selectedNodeId, setSelectedNodeId] = useState<string>(
    () => activeBundle.graph.nodes[0]?.id ?? "node-start",
  );
  const [prefillRequest, setPrefillRequest] = useState<PrefillRequest | null>(null);
  const [viewResetKey, setViewResetKey] = useState(0);
  const [searchNote, setSearchNote] = useState<string | null>(null);
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [lastRequestId, setLastRequestId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [threads, setThreads] = useState<readonly ThreadSummary[]>(() => initialThreads ?? []);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [activeTopicTitle, setActiveTopicTitle] = useState<string>(activeBundle.title);
  const [models, setModels] = useState<readonly WorkspaceModelItem[]>([]);
  const [selectedModel, setSelectedModel] = useState<string>(() => {
    try {
      return window.localStorage.getItem(LAST_MODEL_STORAGE_KEY) ?? "sarvam-105b";
    } catch {
      return "sarvam-105b";
    }
  });
  const selectedModelRef = useRef<string>(selectedModel);
  selectedModelRef.current = selectedModel;
  const [credits, setCredits] = useState<CreditsSummary | null>(null);
  const [messages, setMessages] = useState<readonly WorkspaceMessage[]>([
    {
      id: "init-1",
      role: "system",
      text: signedIn
        ? `Ready to explore "${activeBundle.title}". Send a message below to build checkpoints from your start point toward your goal.`
        : `Previewing "${activeBundle.title}". Guest mode records notes locally; sign in for live AI replies and automatic checkpoints.`,
      createdAtMs: Date.now(),
    },
  ]);

  useEffect(() => {
    if (threadsLoaded && initialThreads !== undefined) {
      setThreads(initialThreads);
    }
  }, [threadsLoaded, initialThreads]);

  const requestViewReset = useCallback((): void => {
    setViewResetKey((prev) => prev + 1);
  }, []);

  const requestComposerText = useCallback((text: string): void => {
    setPrefillRequest((prev) => ({ text, version: (prev?.version ?? 0) + 1 }));
  }, []);

  useEffect(() => {
    if (!signedIn) {
      return;
    }
    let cancelled = false;
    async function loadLiveWorkspace(): Promise<void> {
      let includeProvisioned = false;
      try {
        includeProvisioned = window.localStorage.getItem(SHOW_PROVISIONED_STORAGE_KEY) === "true";
      } catch {
        includeProvisioned = false;
      }
      const modelsPath = includeProvisioned ? "/api/models?includeProvisioned=true" : "/api/models";
      try {
        const [thrRes, modRes, credRes] = await Promise.all([
          threadsLoaded ? Promise.resolve(null) : apiFetch("/api/threads", parseThreadSummaries),
          apiFetch(modelsPath, parseModelsResponse),
          apiFetch("/api/me/credits", parseCreditsSummary),
        ]);
        if (cancelled) {
          return;
        }
        if (thrRes !== null && thrRes.ok && thrRes.envelope?.data) {
          setThreads(thrRes.envelope.data);
          onThreadsLoaded?.(thrRes.envelope.data);
        }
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
      } catch (err: unknown) {
        if (cancelled) {
          return;
        }
        const failed = resolveModelsRefreshFailure(
          formatSubmitError(err, "Failed to load workspace data."),
        );
        setModels(failed.models);
        setSelectedModel(failed.selectedModel);
        setWorkspaceError(failed.errorMessage);
      }
    }
    void loadLiveWorkspace();
    return () => {
      cancelled = true;
    };
  }, [signedIn, threadsLoaded, onThreadsLoaded]);

  useEffect(() => {
    if (pendingTopic !== null && pendingTopic.trim().length > 0) {
      requestComposerText(pendingTopic);
      setActiveThreadId(null);
      setUsingStarterPreview(false);
      setActiveTopicTitle(pendingTopic);
      setSelectedNodeId("node-start");
      requestViewReset();
      setMessages([
        {
          id: `topic-${Date.now()}`,
          role: "system",
          text: signedIn
            ? `Ready to start "${pendingTopic}". Press Send to begin building your checkpoints.`
            : `Ready to start "${pendingTopic}". Guest mode records notes locally; sign in for live AI replies and automatic checkpoints.`,
          createdAtMs: Date.now(),
        },
      ]);
      onClearLaunchState?.();
    } else if (signedIn && initialThreadId !== null) {
      setUsingStarterPreview(false);
      void handleOpenThread(initialThreadId);
      onClearLaunchState?.();
    }
  }, [pendingTopic, initialThreadId, signedIn, requestComposerText, requestViewReset]);

  const hasAssistantMessages = useMemo(
    () => messages.some((m) => m.role === "assistant"),
    [messages],
  );

  const learningMap = useMemo(() => {
    if (usingStarterPreview && !hasAssistantMessages && activeBundle.graph.nodes.length > 0) {
      return buildStarterLearningMap(activeBundle.graph);
    }
    return buildLearningMap(
      activeTopicTitle,
      messages.map((m) => ({ role: m.role, text: m.text })),
    );
  }, [usingStarterPreview, hasAssistantMessages, activeBundle.graph, activeTopicTitle, messages]);

  const activeStarterFile = useMemo(
    () =>
      activeBundle.files.find((f) => f.path === selectedFilePath) ??
      activeBundle.files.find((f) => f.path.endsWith(".md")) ??
      activeBundle.files[0] ??
      null,
    [activeBundle.files, selectedFilePath],
  );

  function handleSelectMapNode(nodeId: string): void {
    setSelectedNodeId(nodeId);
    const matchingPath = `nodes/${nodeId}.md`;
    if (activeBundle.files.some((f) => f.path === matchingPath)) {
      setSelectedFilePath(matchingPath);
    }
  }

  // Compute clean LR or TD coordinates from (depth, lane) so parallel branches spread cleanly
  const { nodeCoords, canvasW, canvasH } = useMemo(() => {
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

    const w =
      orientation === "LR"
        ? Math.max(680, (maxDepth + 1) * depthStep + 60)
        : Math.max(460, laneSpan * laneStep + 230);
    const h =
      orientation === "LR"
        ? Math.max(260, laneSpan * laneStep + 160)
        : Math.max(380, (maxDepth + 1) * depthStep + 70);

    return { nodeCoords: coords, canvasW: w, canvasH: h };
  }, [learningMap, orientation]);

  function handleSwitchStarter(bundle: CartridgeBundle): void {
    onSelectBundle(bundle);
    setActiveThreadId(null);
    setUsingStarterPreview(true);
    setActiveTopicTitle(bundle.title);
    setSelectedNodeId(bundle.graph.nodes[0]?.id ?? "node-start");
    setSelectedFilePath(
      bundle.files.find((f) => f.path.endsWith(".md"))?.path ?? bundle.files[0]?.path ?? "",
    );
    requestViewReset();
    setMessages([
      {
        id: `switch-${Date.now()}`,
        role: "system",
        text: signedIn
          ? `Switched to "${bundle.title}". Send a message below to advance step by step.`
          : `Switched to "${bundle.title}". Guest mode records notes locally; sign in for live AI replies and automatic checkpoints.`,
        createdAtMs: Date.now(),
      },
    ]);
  }

  async function handleOpenThread(threadId: string): Promise<void> {
    const res = await apiFetch(`/api/threads/${threadId}`, parseThreadDetail);
    if (res.ok && res.envelope?.data) {
      setActiveThreadId(threadId);
      setUsingStarterPreview(false);
      setActiveTopicTitle(res.envelope.data.thread.title);
      setLastRequestId(res.envelope.requestId);
      setExportStatus(null);
      requestViewReset();
      setMessages(
        res.envelope.data.messages.map((m) => ({
          id: m.id,
          role: m.role === "user" ? "user" : m.role === "assistant" ? "assistant" : "system",
          text: m.contentText,
          createdAtMs: m.createdAt,
        })),
      );
    } else {
      setLastRequestId(res.envelope?.requestId ?? null);
      setExportStatus(res.envelope?.message ?? "Could not open thread.");
      if (res.status === 404) {
        setThreads((prev) => prev.filter((t) => t.id !== threadId));
        setActiveThreadId((prev) => (prev === threadId ? null : prev));
      }
    }
  }

  async function handleNewThread(): Promise<void> {
    setActiveThreadId(null);
    setUsingStarterPreview(false);
    setActiveTopicTitle("New learning goal");
    setSelectedNodeId("node-start");
    requestViewReset();
    requestComposerText("");
    setMessages([
      {
        id: `new-${Date.now()}`,
        role: "system",
        text: signedIn
          ? "Type what you want to learn below to start a new thread and build its map."
          : "Type what you want to learn below to record local notes, or sign in for live AI replies.",
        createdAtMs: Date.now(),
      },
    ]);
  }

  const refreshCredits = useCallback(async (): Promise<void> => {
    const credRes = await apiFetch("/api/me/credits", parseCreditsSummary);
    if (credRes.ok && credRes.envelope?.data) {
      setCredits(credRes.envelope.data);
    }
  }, []);

  const handleSubmitMessage = useCallback(
    async (trimmed: string): Promise<boolean> => {
      if (trimmed.length === 0 || sending) {
        return false;
      }
      const now = Date.now();
      if (!signedIn) {
        setMessages((prev) => [
          ...prev,
          { id: `u-${now}`, role: "user", text: trimmed, createdAtMs: now },
          {
            id: `s-${now + 1}`,
            role: "system",
            text: "Recorded locally. Sign in for live AI replies and automatic checkpoints.",
            createdAtMs: now + 1,
          },
        ]);
        return true;
      }

      setExportStatus(null);
      setSending(true);
      setWorkspaceError(null);
      let optimisticId: string | null = null;
      try {
        let threadId = activeThreadId;
        if (threadId === null) {
          const created = await apiFetch("/api/threads", parseThreadSummary, {
            method: "POST",
            body: JSON.stringify({ mode: activeBundle.mode, starterId: activeBundle.id }),
          });
          if (!created.ok || !created.envelope?.data) {
            setWorkspaceError(created.envelope?.message ?? "Could not create thread.");
            return false;
          }
          const createdThread = created.envelope.data;
          threadId = createdThread.id;
          setActiveThreadId(threadId);
          setActiveTopicTitle(trimmed.slice(0, 48));
          setThreads((prev) => [createdThread, ...prev]);
        }

        optimisticId = `u-${now}`;
        const currentOptimisticId = optimisticId;
        setMessages((prev) => [...prev, { id: currentOptimisticId, role: "user", text: trimmed, createdAtMs: now }]);
        const chosenMeta = models.find((m) => m.id === selectedModel);
        const activeNode = learningMap.nodes.find((n) => n.id === selectedNodeId);
        const turnRes = await apiFetch(`/api/threads/${threadId}/turn`, parseTurnResponse, {
          method: "POST",
          body: JSON.stringify({
            message: trimmed,
            model: selectedModel,
            contextLength: chosenMeta?.contextLength ?? 128000,
            activeNodeContext: `${activeNode?.kind ?? "start"}: ${activeNode?.label ?? activeTopicTitle}`,
          }),
        });
        setLastRequestId(turnRes.envelope?.requestId ?? null);
        let succeeded = false;
        if (turnRes.ok && turnRes.envelope?.data) {
          const assistant = turnRes.envelope.data.assistantMessage;
          setMessages((prev) => [
            ...prev,
            { id: assistant.id, role: "assistant", text: assistant.contentText, createdAtMs: assistant.createdAt },
          ]);
          const nextTitle = turnRes.envelope.data.title;
          setActiveTopicTitle(nextTitle);
          setThreads((prev) =>
            prev.map((t) => (t.id === threadId ? { ...t, title: nextTitle } : t)),
          );
          succeeded = true;
        } else {
          setMessages((prev) => rollbackFailedMessage(prev, currentOptimisticId));
          setWorkspaceError(turnRes.envelope?.message ?? "Turn failed. Please try again.");
        }
        await refreshCredits();
        return succeeded;
      } catch (err: unknown) {
        if (optimisticId !== null) {
          const failedId = optimisticId;
          setMessages((prev) => rollbackFailedMessage(prev, failedId));
        }
        setWorkspaceError(formatSubmitError(err, "Network error while sending message."));
        return false;
      } finally {
        setSending(false);
      }
    },
    [
      activeBundle.id,
      activeBundle.mode,
      activeThreadId,
      activeTopicTitle,
      learningMap.nodes,
      models,
      refreshCredits,
      selectedModel,
      selectedNodeId,
      sending,
      signedIn,
    ],
  );

  const handleSearchTranscript = useCallback(
    async (query: string): Promise<void> => {
      if (!signedIn || activeThreadId === null || query.trim().length === 0) {
        setSearchNote("Open a saved thread first.");
        return;
      }
      const res = await apiFetch(
        `/api/threads/${activeThreadId}/transcript/search?q=${encodeURIComponent(query.trim())}`,
        parseTranscriptSearchHits,
      );
      if (res.ok && res.envelope?.data) {
        setSearchNote(`${res.envelope.data.length} match(es)`);
      } else {
        setSearchNote("Search unavailable.");
      }
    },
    [signedIn, activeThreadId],
  );

  function handleExportJson(): void {
    const payload = JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        topic: activeTopicTitle,
        orientation,
        learningMap,
        messages,
      },
      null,
      2,
    );
    const blob = new Blob([payload], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `prismoar-map.json`;
    link.click();
    URL.revokeObjectURL(url);
    setExportStatus("Saved prismoar-map.json");
  }

  return (
    <section className="ws-shell">
      <h1 className="sr-only">Workspace: {activeTopicTitle}</h1>
      <div className="ws-toolbar">
        <div className="ws-toolbar-right">
          <button
            type="button"
            className="btn btn-sm"
            aria-expanded={!leftCollapsed}
            onClick={() => setLeftCollapsed((prev) => !prev)}
          >
            {leftCollapsed ? "Show Threads" : "Hide Threads"}
          </button>
          <div className="ws-seg" role="group" aria-label="Graph direction">
            <button
              type="button"
              className={`ws-seg-btn${orientation === "LR" ? " active" : ""}`}
              aria-pressed={orientation === "LR"}
              onClick={() => {
                setOrientation("LR");
                requestViewReset();
              }}
            >
              LR (Top Map)
            </button>
            <button
              type="button"
              className={`ws-seg-btn${orientation === "TD" ? " active" : ""}`}
              aria-pressed={orientation === "TD"}
              onClick={() => {
                setOrientation("TD");
                requestViewReset();
              }}
            >
              TD (Left Map)
            </button>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            aria-expanded={!chatCollapsed}
            onClick={() => setChatCollapsed((prev) => !prev)}
          >
            {chatCollapsed ? "Show Chat" : "Hide Chat"}
          </button>
        </div>

        <div className="ws-toolbar-right">
          {signedIn && models.length > 0 && (
            <select
              className="text-input ws-model-select"
              value={selectedModel}
              onChange={(e) => {
                const nextId = e.target.value;
                setSelectedModel(nextId);
                try {
                  window.localStorage.setItem(LAST_MODEL_STORAGE_KEY, nextId);
                } catch {
                  // Ignore storage errors.
                }
              }}
              aria-label="Chat model"
            >
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName ?? m.id}
                </option>
              ))}
            </select>
          )}
          {signedIn && credits !== null && (
            <span className="tile-tag">
              {credits.byokSaved || getSessionByokKey().length > 0
                ? "BYOK active"
                : `credits: ${credits.percentUsed}% used`}
            </span>
          )}
          <button type="button" className="btn btn-sm btn-primary" onClick={handleExportJson}>
            Export
          </button>
        </div>
      </div>

      {workspaceError !== null && (
        <div className="ws-error-banner" role="alert">
          <span>{workspaceError}</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setWorkspaceError(null)}
            aria-label="Dismiss error"
          >
            Dismiss
          </button>
        </div>
      )}

      <div className={`ws-workbench${leftCollapsed ? " no-left" : ""}`}>
        {!leftCollapsed && (
          <aside className="ws-col ws-sidebar">
            <div className="panel">
              <div className="panel-body">
                <div className="starter-meta">THREADS</div>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => void handleNewThread()}
                >
                  + New Path
                </button>
                <div className="ws-list">
                  {signedIn && threads.length > 0
                    ? threads.slice(0, 8).map((t) => (
                        <button
                          key={t.id}
                          type="button"
                          className={`ws-thread-item${activeThreadId === t.id ? " active" : ""}`}
                          aria-current={activeThreadId === t.id ? "true" : undefined}
                          onClick={() => void handleOpenThread(t.id)}
                        >
                          <strong>{t.title}</strong>
                          <span className="starter-meta">
                            {formatLocalDateTime(t.lastActivityAt)}
                          </span>
                        </button>
                      ))
                    : starters.map((s) => (
                        <button
                          key={s.id}
                          type="button"
                          className={`ws-thread-item${activeTopicTitle === s.title ? " active" : ""}`}
                          aria-current={activeTopicTitle === s.title ? "true" : undefined}
                          onClick={() => handleSwitchStarter(s)}
                        >
                          <strong>{s.title}</strong>
                          <span className="starter-meta">{s.mode}</span>
                        </button>
                      ))}
                </div>
              </div>
            </div>

            <div className="panel">
              <div className="panel-body">
                <div className="starter-meta">SEARCH (FTS5)</div>
                <TranscriptSearchForm onSearch={handleSearchTranscript} />
                <span className="starter-meta" role="status" aria-live="polite">
                  {searchNote ?? ""}
                </span>
                <span
                  className={exportStatus !== null ? "tile-tag" : "sr-only"}
                  role="status"
                  aria-live="polite"
                >
                  {exportStatus ?? ""}
                </span>
              </div>
            </div>
          </aside>
        )}

        <div
          className={`ws-main-split ${orientation === "LR" ? "ws-layout-lr" : "ws-layout-td"}${chatCollapsed ? " chat-hidden" : ""}`}
        >
          {/* INTERACTIVE PAN/ZOOM STATE-MACHINE MAP */}
          <div className="ws-map-stack">
            <LearningMapCanvas
              orientation={orientation}
              activeTopicTitle={activeTopicTitle}
              learningMap={learningMap}
              nodeCoords={nodeCoords}
              canvasW={canvasW}
              canvasH={canvasH}
              selectedNodeId={selectedNodeId}
              onSelectNode={handleSelectMapNode}
              viewResetKey={viewResetKey}
            />
            {activeBundle.files.length > 0 && (
              <div className="ws-map-footer">
                <button
                  type="button"
                  className="btn btn-sm ws-notes-toggle"
                  aria-expanded={starterFilesOpen}
                  onClick={() => setStarterFilesOpen((prev) => !prev)}
                >
                  {starterFilesOpen
                    ? `Hide Starter Notes (${activeBundle.files.length})`
                    : `Starter Notes & Files (${activeBundle.files.length})`}
                </button>
              </div>
            )}
            {starterFilesOpen && activeBundle.files.length > 0 && (
              <div className="ws-starter-notes" aria-label="Starter notes and files">
                <div className="ws-file-tabs" role="tablist" aria-label="Starter bundle files">
                  {activeBundle.files.map((file) => {
                    const isSelected = activeStarterFile?.path === file.path;
                    const matchesSelectedNode = file.path === `nodes/${selectedNodeId}.md`;
                    return (
                      <button
                        key={file.path}
                        type="button"
                        role="tab"
                        aria-selected={isSelected}
                        className={`ws-file-tab${isSelected ? " active" : ""}${matchesSelectedNode ? " node-linked" : ""}`}
                        onClick={() => setSelectedFilePath(file.path)}
                      >
                        {file.path}
                      </button>
                    );
                  })}
                </div>
                {activeStarterFile !== null && (
                  <div className="ws-file-viewer" role="tabpanel">
                    {activeStarterFile.path.endsWith(".md") ? (
                      <SafeMarkdown text={activeStarterFile.content} />
                    ) : (
                      <pre className="ws-file-code">
                        <code>{activeStarterFile.content}</code>
                      </pre>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* COLLAPSIBLE CONVERSATION PANEL */}
          {!chatCollapsed && (
            <div className="panel ws-chat-panel">
              <div className="panel-head">
                <strong>CONVERSATION</strong>
                <span className="starter-meta">
                  {lastRequestId !== null ? `req: ${lastRequestId.slice(0, 8)}` : activeTopicTitle}
                </span>
              </div>
              <div className="panel-body ws-chat-body">
                {!signedIn && (
                  <div className="ws-guest-banner" role="status">
                    <span>Guest mode records messages locally. Sign in for live AI replies.</span>
                    {onSignInClick !== undefined && (
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        onClick={onSignInClick}
                      >
                        Sign in
                      </button>
                    )}
                  </div>
                )}
                <MessageList messages={messages} />
                <ChatComposer
                  sending={sending}
                  prefillRequest={prefillRequest}
                  onSubmitMessage={handleSubmitMessage}
                />
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
