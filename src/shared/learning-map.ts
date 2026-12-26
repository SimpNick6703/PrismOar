export type LearningNodeKind = "start" | "checkpoint" | "detour" | "goal";

export interface LearningNode {
  readonly id: string;
  readonly label: string;
  readonly kind: LearningNodeKind;
  readonly status: "covered" | "active" | "upcoming";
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
}

const STOP_WORDS = new Set<string>([
  "the", "and", "for", "with", "that", "this", "from", "what", "how", "why",
  "are", "you", "your", "want", "learn", "about", "into", "like", "can", "will",
  "they", "their", "have", "does", "did", "when", "where", "which", "would",
  "could", "should", "just", "very", "also", "more", "some", "explain", "basics",
  "walk", "through", "help", "me", "wait", "actually", "etc",
]);

function significantTokens(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t));
  return new Set<string>(tokens);
}

function hasOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const token of a) {
    if (b.has(token)) {
      return true;
    }
    // Simple prefix match catches singular/plural or token/tokenization
    for (const target of b) {
      if (
        (token.length >= 4 && target.startsWith(token.slice(0, 4))) ||
        (target.length >= 4 && token.startsWith(target.slice(0, 4)))
      ) {
        return true;
      }
    }
  }
  return false;
}

function extractHeadings(markdown: string): string[] {
  const out: string[] = [];
  const headingMatches = markdown.matchAll(/#{2,3}\s+([^\n#*`]+)/g);
  for (const match of headingMatches) {
    const clean = (match[1] ?? "").trim().replace(/[?:.]+$/, "");
    if (clean.length >= 3 && clean.length <= 48 && !out.includes(clean)) {
      out.push(clean);
    }
  }
  return out;
}

function shorten(text: string, maxLen = 28): string {
  const clean = text.trim().replace(/\s+/g, " ");
  if (clean.length <= maxLen) {
    return clean;
  }
  return `${clean.slice(0, maxLen - 3).trim()}...`;
}

/**
 * Builds a deterministic, topic-relevant state-machine learning map from a thread's
 * title and conversation messages (zero extra LLM cost).
 *
 * - First node is always Start (left in LR, top in TD).
 * - Last node is always Goal (right in LR, bottom in TD).
 * - Solid edges connect main topic checkpoints.
 * - Dotted edges branch off for tangential/detour questions.
 */
export function buildLearningMap(
  topicTitle: string,
  messages: readonly MapMessageInput[],
): LearningMap {
  const cleanTopic = topicTitle.trim() || "Learning Goal";
  const topicTokens = significantTokens(cleanTopic);
  const anchorTokens = new Set<string>(topicTokens);

  const nodes: LearningNode[] = [
    {
      id: "node-start",
      label: "Start",
      kind: "start",
      status: "covered",
    },
  ];
  const edges: LearningEdge[] = [];

  let lastMainId = "node-start";
  let checkpointIdx = 0;
  let detourIdx = 0;
  const seenLabels = new Set<string>();

  for (const msg of messages) {
    if (msg.role === "assistant") {
      const headings = extractHeadings(msg.text);
      for (const heading of headings) {
        const key = heading.toLowerCase();
        if (seenLabels.has(key) || checkpointIdx >= 6) {
          continue;
        }
        seenLabels.add(key);
        checkpointIdx += 1;
        const id = `node-cp-${checkpointIdx}`;
        for (const tok of significantTokens(heading)) {
          anchorTokens.add(tok);
        }
        nodes.push({
          id,
          label: shorten(heading),
          kind: "checkpoint",
          status: "covered",
        });
        edges.push({
          id: `edge-${lastMainId}-${id}`,
          src: lastMainId,
          dst: id,
          style: "solid",
        });
        lastMainId = id;
      }
    } else if (msg.role === "user") {
      const msgTokens = significantTokens(msg.text);
      // Only treat as a detour when there are real keywords and zero overlap with the topic/checkpoints
      if (
        checkpointIdx > 0 &&
        anchorTokens.size > 0 &&
        msgTokens.size >= 2 &&
        !hasOverlap(msgTokens, anchorTokens) &&
        detourIdx < 3
      ) {
        detourIdx += 1;
        const id = `node-detour-${detourIdx}`;
        nodes.push({
          id,
          label: shorten(msg.text, 24),
          kind: "detour",
          status: "active",
        });
        edges.push({
          id: `edge-${lastMainId}-${id}`,
          src: lastMainId,
          dst: id,
          style: "dotted",
          label: "detour",
        });
      }
    }
  }

  // Mark the most recent main checkpoint active if any exist
  const finalNodes = nodes.map((node) =>
    node.id === lastMainId && node.kind === "checkpoint"
      ? { ...node, status: "active" as const }
      : node,
  );

  const goalId = "node-goal";
  const goalReached = checkpointIdx >= 4;
  const conciseTopic = cleanTopic.includes(":")
    ? (cleanTopic.split(":").pop() ?? cleanTopic).trim()
    : cleanTopic;
  finalNodes.push({
    id: goalId,
    label: shorten(conciseTopic, 28),
    kind: "goal",
    status: goalReached ? "covered" : "upcoming",
  });
  edges.push({
    id: `edge-${lastMainId}-${goalId}`,
    src: lastMainId,
    dst: goalId,
    style: goalReached ? "solid" : "dotted",
    label: goalReached ? "complete" : "next",
  });

  return { nodes: finalNodes, edges };
}
