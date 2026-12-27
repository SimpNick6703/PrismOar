import type { FormEvent, ReactElement } from "react";
import { computeSplitDiff } from "../../../shared/line-diff.js";
import { FormField } from "../FormField.js";
import type { PromptRow, PromptVersionRow } from "./types.js";

interface PromptsTabProps {
  readonly prompts: readonly PromptRow[];
  readonly selectedSlug: string;
  readonly versions: readonly PromptVersionRow[];
  readonly draftMd: string;
  readonly changeSummary: string;
  readonly onSelectPrompt: (slug: string) => void;
  readonly onDraftChange: (value: string) => void;
  readonly onChangeSummaryChange: (value: string) => void;
  readonly onPublish: (e: FormEvent) => void;
  readonly onOpenDiffViewer?: () => void;
}

export function PromptsTab({
  prompts,
  selectedSlug,
  versions,
  draftMd,
  changeSummary,
  onSelectPrompt,
  onDraftChange,
  onChangeSummaryChange,
  onPublish,
  onOpenDiffViewer,
}: PromptsTabProps): ReactElement {
  const latestContent = versions[0]?.content_md ?? "";
  const diffResult = computeSplitDiff(latestContent, draftMd, {
    hideUnchanged: true,
    contextLines: 1,
  });

  return (
    <div className="workspace-grid">
      <div className="panel">
        <div className="panel-head">
          <strong>Prompts</strong>
          <a
            href="/diff"
            className="btn btn-sm"
            onClick={(e) => {
              if (
                onOpenDiffViewer !== undefined &&
                e.button === 0 &&
                !e.metaKey &&
                !e.ctrlKey &&
                !e.shiftKey &&
                !e.altKey
              ) {
                e.preventDefault();
                onOpenDiffViewer();
              }
            }}
          >
            Split Diff Viewer
          </a>
        </div>
        <div className="panel-body">
          {prompts.map((p) => (
            <button
              key={p.slug}
              type="button"
              className={`file-tab${selectedSlug === p.slug ? " active" : ""}`}
              aria-current={selectedSlug === p.slug ? "true" : undefined}
              onClick={() => onSelectPrompt(p.slug)}
            >
              <span>{p.slug}</span>
              <span>{p.title}</span>
            </button>
          ))}
        </div>
      </div>
      <form className="panel" onSubmit={onPublish}>
        <div className="panel-head">
          <strong>{selectedSlug || "Select prompt"}</strong>
          <span className="tile-tag">v{versions[0]?.version_number ?? 0}</span>
        </div>
        <div className="panel-body">
          <FormField label="Prompt template markdown">
            {({ id }) => (
              <textarea
                id={id}
                className="text-area"
                value={draftMd}
                onChange={(e) => onDraftChange(e.target.value)}
                rows={8}
              />
            )}
          </FormField>
          <FormField label="Change summary">
            {({ id }) => (
              <input
                id={id}
                type="text"
                className="text-input"
                value={changeSummary}
                onChange={(e) => onChangeSummaryChange(e.target.value)}
                placeholder="Change summary..."
              />
            )}
          </FormField>
          <button type="submit" className="btn btn-sm btn-primary">
            Publish New Version
          </button>
          {draftMd !== latestContent && (
            <pre className="file-preview">
              {diffResult.rows
                .filter((r) => r.kind !== "equal" && r.kind !== "collapsed")
                .slice(0, 20)
                .map((r) =>
                  r.kind === "add"
                    ? `+ ${r.rightText}`
                    : r.kind === "remove"
                      ? `- ${r.leftText}`
                      : `~ ${r.leftText} -> ${r.rightText}`,
                )
                .join("\n")}
            </pre>
          )}
        </div>
      </form>
    </div>
  );
}
