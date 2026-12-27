import { memo, useEffect, useState, type FormEvent, type ReactElement } from "react";
import type { CartridgeBundle } from "../../../shared/cartridge-schema.js";
import { formatLocalDateTime } from "../../../shared/format-time.js";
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
}: ThreadSidebarProps): ReactElement {
  const [renameOpen, setRenameOpen] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [draftTitle, setDraftTitle] = useState(activeTopicTitle);

  useEffect(() => {
    setRenameOpen(false);
    setConfirmDeleteOpen(false);
    setDraftTitle(activeTopicTitle);
  }, [activeThreadId]);

  function handleOpenRename(): void {
    setConfirmDeleteOpen(false);
    setDraftTitle(activeTopicTitle);
    setRenameOpen(true);
  }

  async function handleConfirmDelete(): Promise<void> {
    if (deleting || onDeleteThread === undefined) {
      return;
    }
    const ok = await onDeleteThread();
    if (ok) {
      setConfirmDeleteOpen(false);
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
      setRenameOpen(false);
    }
  }

  return (
    <aside className="ws-col ws-sidebar">
      <div className="panel">
        <div className="panel-body">
          <div className="ws-pane-head-row">
            <div className="starter-meta">THREADS</div>
            {onCollapse !== undefined && (
              <button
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
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => void onNewThread()}
            >
              + New Path
            </button>
            {signedIn && activeThreadId !== null && (
              <>
                <button
                  type="button"
                  className="btn btn-sm"
                  aria-expanded={renameOpen}
                  onClick={handleOpenRename}
                >
                  Rename
                </button>
                {onDeleteThread !== undefined && (
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    aria-expanded={confirmDeleteOpen}
                    disabled={deleting}
                    onClick={() => {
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
            <div className="ws-rename-form" role="alertdialog" aria-label="Confirm thread deletion">
              <span className="starter-meta">Delete this thread permanently?</span>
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
                  type="button"
                  className="btn btn-sm"
                  disabled={deleting}
                  onClick={() => setConfirmDeleteOpen(false)}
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
            <form className="ws-rename-form" onSubmit={(e) => void handleRenameSubmit(e)}>
              <FormField label="Rename active thread" visuallyHidden>
                {({ id }) => (
                  <input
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
                  onClick={() => setRenameOpen(false)}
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
            {signedIn && threads.length > 0
              ? threads.slice(0, 8).map((t) => (
                  <button
                    key={t.id}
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
          <div className="starter-meta">SEARCH (FTS5)</div>
          <TranscriptSearchForm onSearch={onSearchTranscript} />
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
  );
}
