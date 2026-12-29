export type LearningNodeKind = "start" | "checkpoint" | "branch" | "detour" | "goal";

export interface LearningNode {
  readonly id: string;
  readonly label: string;
  readonly fullLabel?: string | undefined;
  readonly summary?: string | undefined;
  readonly kind: LearningNodeKind;
  readonly status: "covered" | "active" | "upcoming";
  readonly depth: number;
  readonly lane: number;
}

export interface LearningEdge {
  readonly id: string;
  readonly src: string;
  readonly dst: string;
  readonly style: "solid" | "dotted";
  readonly label?: string;
}

export interface LearningMap {
  readonly nodes: readonly LearningNode[];
  readonly edges: readonly LearningEdge[];
}

export interface MapMessageInput {
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly offTopic?: boolean | undefined;
}

export function shorten(text: string, maxLen = 26): string {
  const clean = text.trim().replace(/\s+/g, " ");
  const chars = Array.from(clean);
  if (chars.length <= maxLen) {
    return clean;
  }
  if (maxLen < 4) {
    return chars.slice(0, Math.max(0, maxLen)).join("");
  }
  return `${chars.slice(0, maxLen - 3).join("").trim()}...`;
}
