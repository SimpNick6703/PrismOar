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
  type ReactElement,
  type RefObject,
} from "react";
import type { CartridgeBundle } from "../../../shared/cartridge-schema.js";
import { formatLocalDateTime } from "../../../shared/format-time.js";
import {
  handleEscapeKey,
  useAlertDialogFocus,
  useDisclosureFocus,
  useListRemovalFocus,
} from "../../focus-management.js";
import { FormField } from "../FormField.js";
import type { ThreadSummary } from "./parsers.js";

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

export interface ThreadSidebarProps {
  readonly signedIn: boolean;
  readonly threads: readonly ThreadSummary[];
  readonly activeThreadId: string | null;
  readonly starters: readonly CartridgeBundle[];
  readonly activeTopicTitle: string;
  readonly searchNote: string | null;
  readonly exportStatus: string | null;
  readonly renaming: boolean;
  readonly renameError: string | null;
  readonly deleting?: boolean;
  readonly deleteError?: string | null;
  readonly onNewThread: () => Promise<void>;
  readonly onOpenThread: (threadId: string) => Promise<void>;
  readonly onRenameThread: (newTitle: string) => Promise<boolean>;
  readonly onDeleteThread?: () => Promise<boolean>;
  readonly onSwitchStarter: (bundle: CartridgeBundle) => void;
  readonly onSearchTranscript: (query: string) => Promise<void>;
  readonly onCollapse?: () => void;
  readonly hideButtonRef?: RefObject<HTMLButtonElement | null>;
}

export function ThreadSidebar({
  signedIn,
  threads,
  activeThreadId,
  starters,
  activeTopicTitle,
  searchNote,
  exportStatus,
  renaming,
  renameError,
  deleting = false,
  deleteError = null,
  onNewThread,
  onOpenThread,
  onRenameThread,
  onDeleteThread,
  onSwitchStarter,
  onSearchTranscript,
  onCollapse,
  hideButtonRef,
}: ThreadSidebarProps): ReactElement {
  const [renameOpen, setRenameOpen] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [draftTitle, setDraftTitle] = useState(activeTopicTitle);
  const deleteWarningId = useId();
  const newThreadButtonRef = useRef<HTMLButtonElement | null>(null);
  const renameButtonRef = useRef<HTMLButtonElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const deleteButtonRef = useRef<HTMLButtonElement | null>(null);
  const cancelDeleteButtonRef = useRef<HTMLButtonElement | null>(null);
  const threadButtonRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());

  const visibleThreads = useMemo(() => threads.slice(0, 8), [threads]);
  const visibleThreadIds = useMemo(() => visibleThreads.map((t) => t.id), [visibleThreads]);

  const dismissDeleteDialog = useCallback((): void => {
    setConfirmDeleteOpen(false);
  }, []);

  useAlertDialogFocus({
    open: signedIn && activeThreadId !== null && confirmDeleteOpen,
    cancelButtonRef: cancelDeleteButtonRef,
    triggerRef: deleteButtonRef,
    onDismiss: dismissDeleteDialog,
  });

  const focusThreadById = useCallback((threadId: string): void => {
    threadButtonRefs.current.get(threadId)?.focus();
  }, []);

  const focusNewThreadButton = useCallback((): void => {
    newThreadButtonRef.current?.focus();
  }, []);

  const { recordRemoval, clearPendingRemoval } = useListRemovalFocus({
    itemKeys: visibleThreadIds,
    minFocusableCount: 1,
    focusItemByKey: focusThreadById,
    focusFallback: focusNewThreadButton,
  });

  const {
    markOpenFromUser: markRenameOpenFromUser,
    markCloseFromUser: markRenameCloseFromUser,
    markProgrammatic: markRenameProgrammatic,
  } = useDisclosureFocus({
    open: signedIn && activeThreadId !== null && renameOpen,
    triggerRef: renameButtonRef,
    panelFocusRef: renameInputRef,
  });

  useEffect(() => {
    markRenameProgrammatic();
    setRenameOpen(false);
    setConfirmDeleteOpen(false);
    setDraftTitle(activeTopicTitle);
  }, [activeThreadId, markRenameProgrammatic]);

  function handleOpenRename(): void {
    setConfirmDeleteOpen(false);
    setDraftTitle(activeTopicTitle);
    if (renameOpen) {
      renameInputRef.current?.focus();
      return;
    }
    markRenameOpenFromUser();
    setRenameOpen(true);
  }

  function handleCancelRename(): void {
    markRenameCloseFromUser();
    setRenameOpen(false);
  }

  function handleRenameKeyDown(e: KeyboardEvent<HTMLFormElement>): void {
    if (renaming) {
      return;
    }
    if (
      handleEscapeKey(e.key, () => {
        markRenameCloseFromUser();
        setRenameOpen(false);
      })
    ) {
      e.preventDefault();
    }
  }

  function handleCancelDelete(): void {
    setConfirmDeleteOpen(false);
    queueMicrotask(() => {
      deleteButtonRef.current?.focus();
    });
  }

  async function handleConfirmDelete(): Promise<void> {
    if (deleting || onDeleteThread === undefined) {
      return;
    }
    const deletedId = activeThreadId;
    const deletedIndex = deletedId !== null ? visibleThreadIds.indexOf(deletedId) : -1;
    if (deletedId !== null) {
      recordRemoval(deletedId, deletedIndex >= 0 ? deletedIndex : 0);
    }
    const ok = await onDeleteThread();
    if (ok) {
      setConfirmDeleteOpen(false);
    } else {
      clearPendingRemoval();
    }
  }

  async function handleRenameSubmit(e: FormEvent): Promise<void> {
    e.preventDefault();
    const trimmed = draftTitle.trim();
    if (trimmed.length === 0 || renaming) {
      return;
    }
    const ok = await onRenameThread(trimmed);
    if (ok) {
      markRenameCloseFromUser();
      setRenameOpen(false);
    }
  }

  return (
    <section className="ws-col ws-sidebar" aria-label="Workspace threads">
      <div className="panel">
        <div className="panel-body">
          <div className="ws-pane-head-row">
            <h2 className="starter-meta">THREADS</h2>
            {onCollapse !== undefined && (
              <button
                ref={hideButtonRef}
                type="button"
                className="btn btn-sm ws-pane-toggle-btn"
                aria-expanded={true}
                aria-label="Hide threads sidebar"
                title="Collapse threads sidebar"
                onClick={onCollapse}
              >
                Hide
              </button>
            )}
          </div>
          <div className="ws-sidebar-actions">
            <button
              ref={newThreadButtonRef}
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => void onNewThread()}
            >
              + New Path
            </button>
            {signedIn && activeThreadId !== null && (
              <>
                <button
                  ref={renameButtonRef}
                  type="button"
                  className="btn btn-sm"
                  aria-expanded={renameOpen}
                  onClick={handleOpenRename}
                >
                  Rename
                </button>
                {onDeleteThread !== undefined && (
                  <button
                    ref={deleteButtonRef}
                    type="button"
                    className="btn btn-sm btn-danger"
                    aria-expanded={confirmDeleteOpen}
                    disabled={deleting}
                    onClick={() => {
                      markRenameProgrammatic();
                      setRenameOpen(false);
                      setConfirmDeleteOpen((prev) => !prev);
                    }}
                  >
                    Delete
                  </button>
                )}
              </>
            )}
          </div>
          {signedIn && activeThreadId !== null && confirmDeleteOpen && (
            <div
              className="ws-rename-form"
              role="alertdialog"
              aria-label="Confirm thread deletion"
              aria-describedby={deleteWarningId}
            >
              <span id={deleteWarningId} className="starter-meta">
                Delete this thread permanently?
              </span>
              <div className="ws-rename-actions">
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  disabled={deleting}
                  onClick={() => void handleConfirmDelete()}
                >
                  {deleting ? "Deleting..." : "Confirm Delete"}
                </button>
                <button
                  ref={cancelDeleteButtonRef}
                  type="button"
                  className="btn btn-sm"
                  disabled={deleting}
                  onClick={handleCancelDelete}
                >
                  Cancel
                </button>
              </div>
              {deleteError !== null && (
                <span className="ws-inline-error" role="alert">
                  {deleteError}
                </span>
              )}
            </div>
          )}
          {!confirmDeleteOpen && deleteError !== null && (
            <span className="ws-inline-error" role="alert">
              {deleteError}
            </span>
          )}
          {signedIn && activeThreadId !== null && renameOpen && (
            <form
              className="ws-rename-form"
              onSubmit={(e) => void handleRenameSubmit(e)}
              onKeyDown={handleRenameKeyDown}
            >
              <FormField label="Rename active thread" visuallyHidden>
                {({ id }) => (
                  <input
                    ref={renameInputRef}
                    id={id}
                    type="text"
                    className="text-input"
                    value={draftTitle}
                    onChange={(e) => setDraftTitle(e.target.value)}
                    maxLength={80}
                    placeholder="New thread title"
                    disabled={renaming}
                  />
                )}
              </FormField>
              <div className="ws-rename-actions">
                <button
                  type="submit"
                  className="btn btn-sm btn-primary"
                  disabled={renaming || draftTitle.trim().length === 0}
                >
                  {renaming ? "Saving..." : "Save"}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={renaming}
                  onClick={handleCancelRename}
                >
                  Cancel
                </button>
              </div>
              {renameError !== null && (
                <span className="ws-inline-error" role="alert">
                  {renameError}
                </span>
              )}
            </form>
          )}
          {!renameOpen && renameError !== null && (
            <span className="ws-inline-error" role="alert">
              {renameError}
            </span>
          )}
          <div className="ws-list">
            {signedIn && visibleThreads.length > 0
              ? visibleThreads.map((t) => (
                  <button
                    key={t.id}
                    ref={(el) => {
                      if (el !== null) {
                        threadButtonRefs.current.set(t.id, el);
                      } else {
                        threadButtonRefs.current.delete(t.id);
                      }
                    }}
                    type="button"
                    className={`ws-thread-item${activeThreadId === t.id ? " active" : ""}`}
                    aria-current={activeThreadId === t.id ? "true" : undefined}
                    onClick={() => void onOpenThread(t.id)}
                  >
                    <strong>{t.title}</strong>
                    <span className="starter-meta">{formatLocalDateTime(t.lastActivityAt)}</span>
                  </button>
                ))
              : starters.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    className={`ws-thread-item${activeTopicTitle === s.title ? " active" : ""}`}
                    aria-current={activeTopicTitle === s.title ? "true" : undefined}
                    onClick={() => onSwitchStarter(s)}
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
          <h2 className="starter-meta">SEARCH (FTS5)</h2>
          <TranscriptSearchForm onSearch={onSearchTranscript} />
          <span className="starter-meta" role="status" aria-live="polite">
            {searchNote ?? ""}
          </span>
          {exportStatus !== null && <span className="tile-tag">{exportStatus}</span>}
        </div>
      </div>
    </section>
  );
}
