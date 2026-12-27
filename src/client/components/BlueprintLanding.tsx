import { useState, type FormEvent, type ReactElement } from "react";
import type { CartridgeBundle } from "../../shared/cartridge-schema.js";
import { formatLocalDateTime } from "../../shared/format-time.js";
import { STARTER_MANIFEST } from "../starters.js";

export interface RecentPathSummary {
  readonly id: string;
  readonly title: string;
  readonly mode: string;
  readonly lastActivityAt: number;
}

interface BlueprintLandingProps {
  readonly starters?: readonly CartridgeBundle[];
  readonly signedIn: boolean;
  readonly recentPaths: readonly RecentPathSummary[];
  readonly onStartCustomPath: (topic: string, mode: CartridgeBundle["mode"]) => void;
  readonly onOpenRecentPath: (threadId: string) => void;
  readonly onOpenStarter: (starterId: string) => void;
  readonly onSignInClick: () => void;
}

interface LeanSuggestion {
  readonly key: string;
  readonly label: string;
  readonly prompt: string;
  readonly mode: CartridgeBundle["mode"];
  readonly badge: string;
  readonly starterId?: string;
}

function modeBadge(mode: CartridgeBundle["mode"]): string {
  if (mode === "diagnose") return "Diagnose";
  if (mode === "quest") return "Quest";
  return "Guided";
}

/**
 * Generates up to 3 zero-cost follow-up suggestions deterministically from the
 * user's recent thread titles, loaded starter bundles, or static starter manifest
 * so no extra LLM calls or starter fetches are spent on home loads.
 */
function buildSuggestions(
  recentPaths: readonly RecentPathSummary[],
  starters: readonly CartridgeBundle[],
): readonly LeanSuggestion[] {
  const latest = recentPaths[0];
  if (latest === undefined) {
    if (starters.length > 0) {
      return starters.slice(0, 3).map((bundle) => ({
        key: `starter-bundle-${bundle.id}`,
        label: bundle.title,
        prompt: bundle.title,
        mode: bundle.mode,
        badge: modeBadge(bundle.mode),
        starterId: bundle.id,
      }));
    }
    return STARTER_MANIFEST.slice(0, 3).map((entry) => ({
      key: `starter-manifest-${entry.id}`,
      label: entry.title,
      prompt: entry.title,
      mode: entry.mode,
      badge: modeBadge(entry.mode),
      starterId: entry.id,
    }));
  }
  const second = recentPaths[1];
  const latestMode: CartridgeBundle["mode"] =
    latest.mode === "diagnose" || latest.mode === "quest" ? latest.mode : "guided_chat";

  const out: LeanSuggestion[] = [
    {
      key: `sug-deep-${latest.id}`,
      label: `Go deeper on ${latest.title}`,
      prompt: `Go deeper into edge cases and failure modes for: ${latest.title}`,
      mode: latestMode,
      badge: "Deep dive",
    },
    {
      key: `sug-trade-${latest.id}`,
      label: `Compare tradeoffs for ${latest.title}`,
      prompt: `Compare two alternative approaches and tradeoffs for: ${latest.title}`,
      mode: "guided_chat",
      badge: "Tradeoffs",
    },
  ];

  if (second !== undefined) {
    out.push({
      key: `sug-second-${second.id}`,
      label: `Quiz me on ${second.title}`,
      prompt: `Test my understanding with one scenario question about: ${second.title}`,
      mode: "diagnose",
      badge: "Practice",
    });
  } else {
    out.push({
      key: `sug-quiz-${latest.id}`,
      label: `Quiz me on ${latest.title}`,
      prompt: `Test my understanding with one scenario question about: ${latest.title}`,
      mode: "diagnose",
      badge: "Practice",
    });
  }

  return out;
}

/**
 * Lean, centered home screen inspired by focused AI chat launchers:
 * headline, value subtitle, single prompt box, compact mode pills, guest
 * sign-in cue, and 3 clickable starter or personalized suggestions.
 */
export function BlueprintLanding({
  starters = [],
  signedIn,
  recentPaths,
  onStartCustomPath,
  onOpenRecentPath,
  onOpenStarter,
  onSignInClick,
}: BlueprintLandingProps): ReactElement {
  const [customTopic, setCustomTopic] = useState("");
  const [customMode, setCustomMode] = useState<CartridgeBundle["mode"]>("guided_chat");

  const suggestions = buildSuggestions(recentPaths, starters);

  function handleSubmit(e: FormEvent): void {
    e.preventDefault();
    const trimmed = customTopic.trim();
    if (trimmed.length === 0) {
      return;
    }
    onStartCustomPath(trimmed, customMode);
  }

  return (
    <section className="home-center">
      <h1 className="home-heading">Where should we start?</h1>
      <p className="home-subtitle">
        Turn guided conversations into interactive learning maps and branchable checkpoints.
      </p>

      <form className="home-prompt-shell" onSubmit={handleSubmit}>
        <input
          type="text"
          className="home-prompt-input"
          aria-label="Ask PrismOar"
          value={customTopic}
          onChange={(e) => setCustomTopic(e.target.value)}
          placeholder="What do you want to learn?"
        />
        <button
          type="submit"
          className="btn btn-primary btn-sm home-send-btn"
          disabled={customTopic.trim().length === 0}
        >
          Start
        </button>
      </form>

      <div className="mode-pills" role="group" aria-label="Learning mode">
        {(
          [
            ["guided_chat", "Guided Chat"],
            ["diagnose", "Diagnose"],
            ["quest", "Quest"],
          ] as const
        ).map(([modeId, modeLabel]) => (
          <button
            key={modeId}
            type="button"
            className={`mode-pill${customMode === modeId ? " active" : ""}`}
            aria-pressed={customMode === modeId}
            onClick={() => setCustomMode(modeId)}
          >
            {modeLabel}
          </button>
        ))}
      </div>

      {!signedIn && (
        <div className="home-guest-cue" role="status">
          <span>Preview starter maps locally, or sign in for live AI replies.</span>
          <button
            type="button"
            className="btn btn-sm btn-primary home-guest-signin-btn"
            onClick={onSignInClick}
          >
            Sign in
          </button>
        </div>
      )}

      <div className="suggestion-list" role="group" aria-label="Suggested starting prompts">
        {suggestions.map((item) => (
          <button
            key={item.key}
            type="button"
            className="suggestion-row"
            onClick={() => {
              if (item.starterId !== undefined) {
                onOpenStarter(item.starterId);
              } else {
                onStartCustomPath(item.prompt, item.mode);
              }
            }}
          >
            <span className="suggestion-badge">{item.badge}</span>
            <span className="suggestion-label">{item.label}</span>
          </button>
        ))}
      </div>

      {signedIn && recentPaths.length > 0 && (
        <div className="recent-compact">
          <h2 className="starter-meta recent-heading">Recent paths</h2>
          <div className="suggestion-list">
            {recentPaths.slice(0, 4).map((path) => (
              <button
                key={path.id}
                type="button"
                className="suggestion-row"
                onClick={() => onOpenRecentPath(path.id)}
              >
                <span className="suggestion-label">{path.title}</span>
                <span className="starter-meta">{formatLocalDateTime(path.lastActivityAt)}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
