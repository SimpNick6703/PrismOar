import { useMemo, useState, type ReactElement } from "react";
import { computeSplitDiff } from "../../shared/line-diff.js";

const DEFAULT_LEFT = `<role>
You are a concise technical mentor guiding a learner through a decision graph.
</role>

<constraints>
- Keep replies concise and actionable.
- Reference active graph node IDs when relevant.
- Never fabricate logs, metrics, or citations.
- Ask at most one next-step question.
</constraints>

<context>
{{active_node_context}}
{{compaction_summary}}
</context>

<output_format>
Respond in clean Markdown.
</output_format>`;

const DEFAULT_RIGHT = `<role>
You are a concise technical mentor guiding a learner through a decision graph.
</role>

<constraints>
- Keep replies concise, objective, and actionable.
- Reference active graph node IDs when relevant.
- Never fabricate logs, metrics, or citations.
- Ask at most one focused next-step question.
- Cite confidence calibration when comparing branches.
</constraints>

<context>
{{active_node_context}}
{{compaction_summary}}
</context>

<output_format>
Respond in clean Markdown.
</output_format>`;

/**
 * Interactive GitHub-style side-by-side split diff viewer powered by src/shared/line-diff.ts.
 * Includes a "Hide unchanged lines" toggle matching the Admin Prompts console spec.
 *
 * Example:
 * ```tsx
 * <SplitDiffDemo />
 * ```
 */
export function SplitDiffDemo(): ReactElement {
  const [leftText, setLeftText] = useState(DEFAULT_LEFT);
  const [rightText, setRightText] = useState(DEFAULT_RIGHT);
  const [hideUnchanged, setHideUnchanged] = useState(true);

  const diff = useMemo(
    () => computeSplitDiff(leftText, rightText, { hideUnchanged, contextLines: 2 }),
    [leftText, rightText, hideUnchanged],
  );

  return (
    <section>
      <div className="section-title">
        <h1>Prompt Split Diff Viewer</h1>
        <div className="hero-actions">
          <span className="starter-meta">{diff.changedCount} changed lines</span>
          <button
            type="button"
            className={`btn btn-sm${hideUnchanged ? " btn-primary" : ""}`}
            aria-pressed={hideUnchanged}
            onClick={() => setHideUnchanged((prev) => !prev)}
          >
            {hideUnchanged ? "Show all lines" : "Hide unchanged lines"}
          </button>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <strong>Markdown + XML Role Tags (Client-Side Diff · 0 ms Worker CPU)</strong>
          <span className="tile-tag">split view</span>
        </div>
        <div className="panel-body">
          <div className="diff-editors">
            <label>
              <div className="starter-meta diff-editor-label">
                Version 1 (base)
              </div>
              <textarea
                className="text-area"
                value={leftText}
                onChange={(e) => setLeftText(e.target.value)}
              />
            </label>
            <label>
              <div className="starter-meta diff-editor-label">
                Version 2 (draft)
              </div>
              <textarea
                className="text-area"
                value={rightText}
                onChange={(e) => setRightText(e.target.value)}
              />
            </label>
          </div>

          <div className="diff-table-wrap">
            <table className="diff-table">
              <caption className="sr-only">Side-by-side prompt revision comparison</caption>
              <thead>
                <tr>
                  <th scope="col" className="diff-ln">
                    V1
                  </th>
                  <th scope="col">Version 1 (base)</th>
                  <th scope="col" className="diff-ln">
                    V2
                  </th>
                  <th scope="col">Version 2 (draft)</th>
                </tr>
              </thead>
              <tbody>
                {diff.rows.map((row, idx) => {
                  if (row.kind === "collapsed") {
                    return (
                      <tr key={`col-${idx}`} className="diff-row-collapsed">
                        <td colSpan={4}>
                          ... {row.hiddenCount ?? 0} unchanged lines hidden ...
                        </td>
                      </tr>
                    );
                  }
                  const cls =
                    row.kind === "add"
                      ? "diff-row-add"
                      : row.kind === "remove"
                        ? "diff-row-remove"
                        : row.kind === "change"
                          ? "diff-row-change"
                          : "";
                  return (
                    <tr key={`row-${idx}`} className={cls}>
                      <td className="diff-ln">{row.leftLine ?? ""}</td>
                      <td>
                        {row.kind === "remove" && (
                          <>
                            <span className="diff-marker diff-marker-remove" aria-hidden="true">
                              -
                            </span>
                            <span className="sr-only">Removed: </span>
                          </>
                        )}
                        {row.kind === "change" && (
                          <>
                            <span className="diff-marker diff-marker-change" aria-hidden="true">
                              ~
                            </span>
                            <span className="sr-only">Changed: </span>
                          </>
                        )}
                        {row.leftText}
                      </td>
                      <td className="diff-ln">{row.rightLine ?? ""}</td>
                      <td>
                        {row.kind === "add" && (
                          <>
                            <span className="diff-marker diff-marker-add" aria-hidden="true">
                              +
                            </span>
                            <span className="sr-only">Added: </span>
                          </>
                        )}
                        {row.kind === "change" && (
                          <>
                            <span className="diff-marker diff-marker-change" aria-hidden="true">
                              ~
                            </span>
                            <span className="sr-only">Changed: </span>
                          </>
                        )}
                        {row.rightText}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </section>
  );
}
