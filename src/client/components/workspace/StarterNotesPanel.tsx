import { useCallback, type ReactElement } from "react";
import type { CartridgeBundle } from "../../../shared/cartridge-schema.js";
import { SafeMarkdown } from "../SafeMarkdown.js";
import { useAccessibleTabs } from "../useAccessibleTabs.js";

export interface StarterNotesPanelProps {
  readonly files: CartridgeBundle["files"];
  readonly open: boolean;
  readonly selectedNodeId: string;
  readonly activeStarterFile: CartridgeBundle["files"][number] | null;
  readonly onToggleOpen: () => void;
  readonly onSelectFilePath: (path: string) => void;
}

export function StarterNotesPanel({
  files,
  open,
  selectedNodeId,
  activeStarterFile,
  onToggleOpen,
  onSelectFilePath,
}: StarterNotesPanelProps): ReactElement | null {
  const activeIndex = Math.max(
    0,
    files.findIndex((file) => file.path === activeStarterFile?.path),
  );

  const handleSelectIndex = useCallback(
    (index: number): void => {
      const target = files[index];
      if (target !== undefined) {
        onSelectFilePath(target.path);
      }
    },
    [files, onSelectFilePath],
  );

  const { getTabProps, getTabPanelProps } = useAccessibleTabs({
    count: files.length,
    activeIndex,
    onSelectIndex: handleSelectIndex,
  });

  if (files.length === 0) {
    return null;
  }

  return (
    <>
      <div className="ws-map-footer">
        <button
          type="button"
          className="btn btn-sm ws-notes-toggle"
          aria-expanded={open}
          onClick={onToggleOpen}
        >
          {open ? `Hide Starter Notes (${files.length})` : `Starter Notes & Files (${files.length})`}
        </button>
      </div>
      {open && (
        <section className="ws-starter-notes" aria-label="Starter notes and files">
          <div className="ws-file-tabs" role="tablist" aria-label="Starter bundle files">
            {files.map((file, index) => {
              const isSelected = index === activeIndex;
              const matchesSelectedNode = file.path === `nodes/${selectedNodeId}.md`;
              const tabProps = getTabProps(index);
              return (
                <button
                  key={file.path}
                  type="button"
                  {...tabProps}
                  className={`ws-file-tab${isSelected ? " active" : ""}${matchesSelectedNode ? " node-linked" : ""}`}
                  onClick={() => onSelectFilePath(file.path)}
                >
                  {file.path}
                </button>
              );
            })}
          </div>
          {activeStarterFile !== null && (
            <div className="ws-file-viewer" {...getTabPanelProps()}>
              {activeStarterFile.path.endsWith(".md") ? (
                <SafeMarkdown text={activeStarterFile.content} />
              ) : (
                <pre className="ws-file-code">
                  <code>{activeStarterFile.content}</code>
                </pre>
              )}
            </div>
          )}
        </section>
      )}
    </>
  );
}
