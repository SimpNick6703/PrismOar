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
        <h2>Prompt Split Diff Viewer</h2>
        <div className="hero-actions">
          <span className="starter-meta">{diff.changedCount} changed lines</span>
          <button
            type="button"
            className={`btn btn-sm${hideUnchanged ? " btn-primary" : ""}`}
            onClick={() => setHideUnchanged((prev) => !prev)}
          >
            {hideUnchanged ? "Showing changes only" : "Hide unchanged lines"}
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
              <div className="starter-meta" style={{ marginBottom: "6px" }}>
                Version 1 (base)
              </div>
              <textarea
                className="text-area"
                value={leftText}
                onChange={(e) => setLeftText(e.target.value)}
              />
            </label>
            <label>
              <div className="starter-meta" style={{ marginBottom: "6px" }}>
                Version 2 (draft)
              </div>
              <textarea
                className="text-area"
                value={rightText}
                onChange={(e) => setRightText(e.target.value)}
              />
            </label>
          </div>

          <div style={{ overflowX: "auto" }}>
            <table className="diff-table">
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
                      <td>{row.leftText}</td>
                      <td className="diff-ln">{row.rightLine ?? ""}</td>
                      <td>{row.rightText}</td>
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
