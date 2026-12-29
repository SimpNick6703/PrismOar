import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactElement, type SetStateAction } from "react";
import type { CartridgeBundle } from "../../shared/cartridge-schema.js";
import { buildLearningMap, buildStarterLearningMap } from "../../shared/learning-map.js";
import { useDisclosureFocus, usePairedToggleFocus } from "../focus-management.js";
import type { WorkspaceMessage } from "../workspace-state.js";
import { LiveAnnouncer } from "./LiveAnnouncer.js";
import { ChatPane } from "./workspace/ChatPane.js";
import { LearningMapCanvas } from "./workspace/LearningMapCanvas.js";
import {
  computeMapLayout,
  type Orientation,
  type PrefillRequest,
  type ThreadSummary,
  type WorkspaceViewProps,
} from "./workspace/parsers.js";
import { StarterNotesPanel } from "./workspace/StarterNotesPanel.js";
import { ThreadSidebar } from "./workspace/ThreadSidebar.js";
import { useGitSnapshot } from "./workspace/useGitSnapshot.js";
import { useThreadActions } from "./workspace/useThreadActions.js";
import { PENDING_THREAD_LOCK_KEY } from "./workspace/useTurnSubmission.js";
import {
  buildLaunchTopicMessage,
  buildNewThreadMessage,
  buildWelcomeMessage,
  exportWorkspaceMapJson,
  useWorkspaceBootstrap,
} from "./workspace/useWorkspaceBootstrap.js";
import { WorkspaceToolbar } from "./workspace/WorkspaceToolbar.js";

const DocIntelLazyPanel = lazy(() =>
  import("./workspace/DocIntelLazyPanel.js").then((mod) => ({ default: mod.DocIntelLazyPanel })),
);
const GitSnapshotPanel = lazy(() =>
  import("./workspace/GitSnapshotPanel.js").then((mod) => ({ default: mod.GitSnapshotPanel })),
);

export type { ThreadSummary } from "./workspace/parsers.js";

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
  startersLoading = false,
  starterError = null,
  onRetryStarters,
  workspacePrefetch = null,
}: WorkspaceViewProps): ReactElement {
  const [orientation, setOrientation] = useState<Orientation>(() =>
    typeof window !== "undefined" && typeof window.innerWidth === "number" && window.innerWidth < 768
      ? "TD"
      : "LR",
  );
  const [leftCollapsed, setLeftCollapsed] = useState<boolean>(() =>
    typeof window !== "undefined" && typeof window.innerWidth === "number" ? window.innerWidth < 768 : false,
  );
  const [chatCollapsed, setChatCollapsed] = useState(false);
  const [starterFilesOpen, setStarterFilesOpen] = useState(false);
  const [selectedFilePath, setSelectedFilePath] = useState<string>(
    () => activeBundle?.files.find((f) => f.path.endsWith(".md"))?.path ?? activeBundle?.files[0]?.path ?? "",
  );
  const [usingStarterPreview, setUsingStarterPreview] = useState<boolean>(
    () => pendingTopic === null && initialThreadId === null,
  );
  const [selectedNodeId, setSelectedNodeId] = useState<string>(
    () => activeBundle?.graph.nodes[0]?.id ?? "node-start",
  );
  const [prefillRequest, setPrefillRequest] = useState<PrefillRequest | null>(null);
  const [viewResetKey, setViewResetKey] = useState(0);
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [lastRequestId, setLastRequestId] = useState<string | null>(null);
  const [docIntelOpen, setDocIntelOpen] = useState(false);

  const showThreadsButtonRef = useRef<HTMLButtonElement | null>(null);
  const hideThreadsButtonRef = useRef<HTMLButtonElement | null>(null);
  const showChatButtonRef = useRef<HTMLButtonElement | null>(null);
  const hideChatButtonRef = useRef<HTMLButtonElement | null>(null);
  const docIntelButtonRef = useRef<HTMLButtonElement | null>(null);
  const exportSummaryRef = useRef<HTMLElement | null>(null);

  const threadsFocus = usePairedToggleFocus({
    collapsed: leftCollapsed,
    showButtonRef: showThreadsButtonRef,
    hideButtonRef: hideThreadsButtonRef,
  });
  const chatFocus = usePairedToggleFocus({
    collapsed: chatCollapsed,
    showButtonRef: showChatButtonRef,
    hideButtonRef: hideChatButtonRef,
  });
  const docIntelFocus = useDisclosureFocus({ open: docIntelOpen, triggerRef: docIntelButtonRef });

  const [threads, setThreads] = useState<readonly ThreadSummary[]>(() => initialThreads ?? []);
  const pendingThreadsSyncRef = useRef(false);
  const setThreadsAndSyncParent = useCallback(
    (updater: SetStateAction<readonly ThreadSummary[]>): void => {
      pendingThreadsSyncRef.current = true;
      setThreads(updater);
    },
    [],
  );

  useEffect(() => {
    if (!pendingThreadsSyncRef.current) {
      return;
    }
    pendingThreadsSyncRef.current = false;
    onThreadsLoaded?.(threads);
  }, [threads, onThreadsLoaded]);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const activeThreadIdRef = useRef<string | null>(activeThreadId);
  activeThreadIdRef.current = activeThreadId;

  const [activeTopicTitle, setActiveTopicTitle] = useState<string>(
    () => activeBundle?.title ?? pendingTopic ?? "Workspace",
  );
  const [messages, setMessages] = useState<readonly WorkspaceMessage[]>(() => [
    buildWelcomeMessage(activeBundle, signedIn),
  ]);

  const bootstrap = useWorkspaceBootstrap({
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
  });

  const requestViewReset = useCallback((): void => setViewResetKey((prev) => prev + 1), []);
  const requestComposerText = useCallback(
    (text: string): void => setPrefillRequest((prev) => ({ text, version: (prev?.version ?? 0) + 1 })),
    [],
  );

  const hasAssistantMessages = useMemo(() => messages.some((m) => m.role === "assistant"), [messages]);
  const learningMap = useMemo(() => {
    if (usingStarterPreview && !hasAssistantMessages && activeBundle !== null && activeBundle.graph.nodes.length > 0) {
      return buildStarterLearningMap(activeBundle.graph);
    }
    return buildLearningMap(
      activeTopicTitle,
      messages.map((m) => ({ role: m.role, text: m.text, ...(m.offTopic !== undefined ? { offTopic: m.offTopic } : {}) })),
    );
  }, [usingStarterPreview, hasAssistantMessages, activeBundle, activeTopicTitle, messages]);

  const activeStarterFile = useMemo(
    () =>
      activeBundle?.files.find((f) => f.path === selectedFilePath) ??
      activeBundle?.files.find((f) => f.path.endsWith(".md")) ??
      activeBundle?.files[0] ??
      null,
    [activeBundle, selectedFilePath],
  );

  const git = useGitSnapshot({
    signedIn,
    activeThreadIdRef,
    activeMode: activeBundle?.mode ?? "guided_chat",
    activeTopicTitle,
    messages,
    learningMap,
    onRequestId: setLastRequestId,
    onWorkspaceError: setWorkspaceError,
  });
  const gitSnapshotFocus = useDisclosureFocus({ open: git.gitSnapshot !== null, triggerRef: exportSummaryRef });

  const actions = useThreadActions({
    signedIn,
    activeBundle,
    activeThreadIdRef,
    activeTopicTitle,
    learningMap,
    models: bootstrap.models,
    selectedModel: bootstrap.selectedModel,
    selectedNodeId,
    threads,
    workspacePrefetch,
    setThreads: setThreadsAndSyncParent,
    setActiveThreadId,
    setUsingStarterPreview,
    setActiveTopicTitle,
    setSelectedNodeId,
    setMessages,
    setLastRequestId,
    setExportStatus,
    setWorkspaceError,
    setCredits: bootstrap.setCredits,
    requestViewReset,
    requestComposerText,
    clearGitSnapshot: git.clearGitSnapshot,
  });

  useEffect(() => {
    if (pendingTopic !== null && pendingTopic.trim().length > 0) {
      requestComposerText(pendingTopic);
      activeThreadIdRef.current = null;
      setActiveThreadId(null);
      setUsingStarterPreview(false);
      setActiveTopicTitle(pendingTopic);
      setSelectedNodeId("node-start");
      actions.resetThreadLocalState();
      requestViewReset();
      setMessages([buildLaunchTopicMessage(pendingTopic, signedIn)]);
      onClearLaunchState?.();
    } else if (signedIn && initialThreadId !== null) {
      setUsingStarterPreview(false);
      void actions.handleOpenThread(initialThreadId);
      onClearLaunchState?.();
    }
  }, [pendingTopic, initialThreadId, signedIn, requestComposerText, requestViewReset, actions.resetThreadLocalState, actions.handleOpenThread, onClearLaunchState]);

  const handleSidebarOpenThread = useCallback(
    async (threadId: string): Promise<void> => {
      await actions.handleOpenThread(threadId);
    },
    [actions.handleOpenThread],
  );

  const handleSelectMapNode = useCallback(
    (nodeId: string): void => {
      setSelectedNodeId(nodeId);
      const matchingPath = `nodes/${nodeId}.md`;
      if (activeBundle !== null && activeBundle.files.some((f) => f.path === matchingPath)) {
        setSelectedFilePath(matchingPath);
      }
    },
    [activeBundle],
  );

  const { nodeCoords, canvasW, canvasH } = useMemo(() => computeMapLayout(learningMap, orientation), [learningMap, orientation]);

  function handleSwitchStarter(bundle: CartridgeBundle): void {
    onSelectBundle(bundle);
    activeThreadIdRef.current = null;
    setActiveThreadId(null);
    setUsingStarterPreview(true);
    setActiveTopicTitle(bundle.title);
    setSelectedNodeId(bundle.graph.nodes[0]?.id ?? "node-start");
    setSelectedFilePath(bundle.files.find((f) => f.path.endsWith(".md"))?.path ?? bundle.files[0]?.path ?? "");
    actions.resetThreadLocalState();
    requestViewReset();
    setMessages([buildWelcomeMessage(bundle, signedIn)]);
  }

  async function handleNewThread(): Promise<void> {
    activeThreadIdRef.current = null;
    setActiveThreadId(null);
    setUsingStarterPreview(false);
    setActiveTopicTitle("New learning goal");
    setSelectedNodeId("node-start");
    actions.resetThreadLocalState();
    requestViewReset();
    requestComposerText("");
    setMessages([buildNewThreadMessage(signedIn)]);
  }

  return (
    <section className="ws-shell">
      <h1 className="sr-only">Workspace: {activeTopicTitle}</h1>
      <LiveAnnouncer message={exportStatus} tone="polite" visuallyHidden />
      <WorkspaceToolbar
        leftCollapsed={leftCollapsed}
        onToggleLeft={() => setLeftCollapsed((prev) => { if (prev) threadsFocus.markExpandedByUser(); else threadsFocus.markCollapsedByUser(); return !prev; })}
        orientation={orientation}
        onSelectOrientation={(next) => { setOrientation(next); requestViewReset(); }}
        chatCollapsed={chatCollapsed}
        onToggleChat={() => setChatCollapsed((prev) => { if (prev) chatFocus.markExpandedByUser(); else chatFocus.markCollapsedByUser(); return !prev; })}
        signedIn={signedIn}
        activeThreadId={activeThreadId}
        models={bootstrap.models}
        selectedModel={bootstrap.selectedModel}
        onSelectModel={bootstrap.setSelectedModel}
        credits={bootstrap.credits}
        importing={actions.importing}
        preparingGitSnapshot={git.preparingGitSnapshot}
        docIntelOpen={docIntelOpen}
        onToggleDocIntel={() => setDocIntelOpen((prev) => !prev)}
        onImportJsonFile={actions.handleImportJsonFile}
        onPrepareGitSnapshot={git.handlePrepareGitSnapshot}
        onExportJson={() => { exportWorkspaceMapJson({ topic: activeTopicTitle, orientation, learningMap, messages }); setExportStatus("Saved prismoar-map.json"); }}
        workspaceError={workspaceError}
        onDismissError={() => setWorkspaceError(null)}
        showThreadsButtonRef={showThreadsButtonRef}
        showChatButtonRef={showChatButtonRef}
        docIntelButtonRef={docIntelButtonRef}
        exportSummaryRef={exportSummaryRef}
      />

      {signedIn && docIntelOpen && (
        <Suspense fallback={<p className="starter-meta" role="status">Loading Document AI...</p>}>
          <DocIntelLazyPanel
            provider={bootstrap.docIntelProvider}
            onInsertIntoChat={(markdown, language) => {
              requestComposerText(`Help me study these extracted document notes (${language}):\n\n${markdown.trim().slice(0, 8_000)}`);
              chatFocus.markProgrammaticChange();
              setChatCollapsed(false);
            }}
            onDismiss={() => { docIntelFocus.markCloseFromUser(); setDocIntelOpen(false); }}
          />
        </Suspense>
      )}

      {git.gitSnapshot !== null && (
        <Suspense fallback={<p className="starter-meta" role="status">Loading Git snapshot...</p>}>
          <GitSnapshotPanel
            state={git.gitSnapshot}
            finalizing={git.finalizingGitHead}
            finalizeError={git.gitFinalizeError}
            onFinalizeHead={git.handleFinalizeGitHead}
            onDismiss={() => { gitSnapshotFocus.markCloseFromUser(); git.clearGitSnapshot(); }}
          />
        </Suspense>
      )}

      {usingStarterPreview && activeBundle === null && starterError !== null && (
        <section className="starter-error-card" role="alert" aria-live="assertive">
          <h2>Unable to load starter bundles</h2>
          <p className="starter-error-detail">{starterError}</p>
          {onRetryStarters !== undefined && (
            <div>
              <button type="button" className="btn btn-sm btn-primary" onClick={onRetryStarters} disabled={startersLoading}>
                {startersLoading ? "Retrying..." : "Retry"}
              </button>
            </div>
          )}
        </section>
      )}

      <div className={`ws-workbench${leftCollapsed ? " no-left" : ""}`}>
        {!leftCollapsed && (
          <ThreadSidebar
            signedIn={signedIn}
            threads={threads}
            activeThreadId={activeThreadId}
            starters={starters}
            activeTopicTitle={activeTopicTitle}
            searchNote={actions.searchNote}
            exportStatus={exportStatus}
            renaming={actions.renaming}
            renameError={actions.renameError}
            deleting={actions.deletingThread}
            deleteError={actions.deleteThreadError}
            onNewThread={handleNewThread}
            onOpenThread={handleSidebarOpenThread}
            onRenameThread={actions.handleRenameThread}
            onDeleteThread={actions.handleDeleteThread}
            onSwitchStarter={handleSwitchStarter}
            onSearchTranscript={actions.handleSearchTranscript}
            onCollapse={() => { threadsFocus.markCollapsedByUser(); setLeftCollapsed(true); }}
            hideButtonRef={hideThreadsButtonRef}
          />
        )}

        <div className={`ws-main-split ${orientation === "LR" ? "ws-layout-lr" : "ws-layout-td"}${chatCollapsed ? " chat-hidden" : ""}`}>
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
            {!signedIn && usingStarterPreview && activeBundle !== null && (
              <StarterNotesPanel
                files={activeBundle.files}
                open={starterFilesOpen}
                selectedNodeId={selectedNodeId}
                activeStarterFile={activeStarterFile}
                onToggleOpen={() => setStarterFilesOpen((prev) => !prev)}
                onSelectFilePath={setSelectedFilePath}
              />
            )}
          </div>

          {!chatCollapsed && (
            <ChatPane
              lastRequestId={lastRequestId}
              activeTopicTitle={activeTopicTitle}
              activeThreadId={activeThreadId}
              signedIn={signedIn}
              onSignInClick={onSignInClick}
              messages={messages}
              sending={actions.sendingThreadIds.has(activeThreadId ?? PENDING_THREAD_LOCK_KEY)}
              streamingReplyStore={actions.streamingReplyStore}
              streamingMessageId={actions.streamingMessageId}
              streamStatusMessage={actions.streamStatusMessage}
              prefillRequest={prefillRequest}
              onSubmitMessage={actions.handleSubmitMessage}
              compaction={actions.activeCompaction}
              hasMoreMessages={actions.hasMoreMessages}
              loadingEarlier={actions.loadingEarlier}
              onLoadEarlier={actions.handleLoadEarlierMessages}
              onCollapse={() => { chatFocus.markCollapsedByUser(); setChatCollapsed(true); }}
              hideButtonRef={hideChatButtonRef}
            />
          )}
        </div>
      </div>
    </section>
  );
}
