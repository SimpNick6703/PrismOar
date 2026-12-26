export type LearningNodeKind = "start" | "checkpoint" | "branch" | "detour" | "goal";

export interface LearningNode {
  readonly id: string;
  readonly label: string;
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
}

const STOP_WORDS = new Set<string>([
  "the", "and", "for", "with", "that", "this", "from", "what", "how", "why",
  "are", "you", "your", "want", "learn", "about", "into", "like", "can", "will",
  "they", "their", "have", "does", "did", "when", "where", "which", "would",
  "could", "should", "just", "very", "also", "more", "some", "explain", "basics",
  "walk", "through", "help", "me", "wait", "actually", "etc", "lets", "explore",
  "things", "one",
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

function shorten(text: string, maxLen = 26): string {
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

function extractSections(markdown: string): Array<{ title: string; branches: string[] }> {
  const sections: Array<{ title: string; branches: string[] }> = [];
  const lines = markdown.split(/\r?\n/);

  let current: { title: string; branches: string[] } | null = null;
  let inFence = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!inFence && /^```[^`]*$/.test(line)) {
      inFence = true;
      continue;
    }
    if (inFence) {
      if (/^```\s*$/.test(line)) {
        inFence = false;
      }
      continue;
    }
    const headingMatch = /^#{2,3}\s+(.+)$/.exec(line);
    if (headingMatch !== null && headingMatch[1] !== undefined) {
      const cleanTitle = headingMatch[1].replace(/[*`?:.]+$/g, "").replace(/\*\*/g, "").trim();
      if (cleanTitle.length >= 3) {
        current = { title: cleanTitle, branches: [] };
        sections.push(current);
      }
      continue;
    }
    if (current !== null && current.branches.length < 4) {
      const boldBullet = /^(?:\d+\.|[-*])\s+\*\*([^*]+)\*\*/.exec(line);
      if (boldBullet !== null && boldBullet[1] !== undefined) {
        const label = boldBullet[1].replace(/[:.,]+$/g, "").trim();
        if (label.length >= 2 && label.length <= 28 && !current.branches.includes(label)) {
          current.branches.push(label);
        }
      }
    }
  }
  return sections;
}

/**
 * Builds a branching state-machine DAG from a thread's title and messages:
 * - Start node at depth 0
 * - Checkpoints extract headings across turns
 * - Parallel numbered/bold sub-topics fan out into side-by-side branches
 * - Follow-up checkpoints merge prior open branches forward (solid vs dotted)
 * - Off-topic user turns branch off as dotted detours
 * - Goal node anchors the end of the path
 */
export function buildLearningMap(
  topicTitle: string,
  messages: readonly MapMessageInput[],
): LearningMap {
  const rawTopic = topicTitle.trim();
  const cleanTopic = rawTopic.replace(/^[\s:]+|[\s:]+$/g, "") || "Learning Goal";
  const afterColon = rawTopic.includes(":")
    ? (rawTopic.split(":").pop() ?? "").trim()
    : "";
  const conciseTopic = afterColon.length > 0 ? afterColon : cleanTopic;
  const anchorTokens = significantTokens(cleanTopic);

  const nodes: LearningNode[] = [
    { id: "node-start", label: "Start", kind: "start", status: "covered", depth: 0, lane: 0 },
  ];
  const edges: LearningEdge[] = [];

  let openFrontier: string[] = ["node-start"];
  let currentDepth = 0;
  let nodeCounter = 0;
  let detourCounter = 0;
  const seenLabels = new Set<string>();

  for (const msg of messages) {
    if (msg.role === "assistant") {
      const sections = extractSections(msg.text);
      for (const sec of sections) {
        const key = sec.title.toLowerCase();
        if (seenLabels.has(key) || nodeCounter >= 18) {
          continue;
        }
        seenLabels.add(key);
        nodeCounter += 1;
        currentDepth += 1;
        const cpId = `node-cp-${nodeCounter}`;
        for (const tok of significantTokens(sec.title)) {
          anchorTokens.add(tok);
        }

        nodes.push({
          id: cpId,
          label: shorten(sec.title),
          kind: "checkpoint",
          status: "covered",
          depth: currentDepth,
          lane: 0,
        });

        const mergedIds = new Set<string>(openFrontier);
        for (let ni = 0; ni < nodes.length; ni += 1) {
          const existing = nodes[ni];
          if (
            existing !== undefined &&
            mergedIds.has(existing.id) &&
            existing.kind === "branch" &&
            existing.status === "upcoming"
          ) {
            nodes[ni] = { ...existing, status: "covered" };
          }
        }

        openFrontier.forEach((srcId, idx) => {
          edges.push({
            id: `edge-${srcId}-${cpId}-${idx}`,
            src: srcId,
            dst: cpId,
            style: idx === 0 ? "solid" : "dotted",
          });
        });

        if (sec.branches.length >= 2 && nodeCounter + sec.branches.length <= 20) {
          const branchDepth = currentDepth + 1;
          const nextFrontier: string[] = [];
          const half = (sec.branches.length - 1) / 2;
          sec.branches.forEach((branchLabel, bi) => {
            nodeCounter += 1;
            const brId = `node-br-${nodeCounter}`;
            for (const tok of significantTokens(branchLabel)) {
              anchorTokens.add(tok);
            }
            nodes.push({
              id: brId,
              label: shorten(branchLabel, 22),
              kind: "branch",
              status: "upcoming",
              depth: branchDepth,
              lane: bi - half,
            });
            edges.push({
              id: `edge-${cpId}-${brId}`,
              src: cpId,
              dst: brId,
              style: "dotted",
            });
            nextFrontier.push(brId);
          });
          currentDepth = branchDepth;
          openFrontier = nextFrontier;
        } else {
          openFrontier = [cpId];
        }
      }
    } else if (msg.role === "user") {
      const msgTokens = significantTokens(msg.text);
      if (
        nodeCounter > 0 &&
        anchorTokens.size > 0 &&
        msgTokens.size >= 2 &&
        !hasOverlap(msgTokens, anchorTokens) &&
        detourCounter < 4
      ) {
        detourCounter += 1;
        const detourId = `node-detour-${detourCounter}`;
        const parentId = openFrontier[0] ?? "node-start";
        nodes.push({
          id: detourId,
          label: shorten(msg.text, 22),
          kind: "detour",
          status: "active",
          depth: Math.max(1, currentDepth),
          lane: 2 + (detourCounter - 1) * 0.6,
        });
        edges.push({
          id: `edge-${parentId}-${detourId}`,
          src: parentId,
          dst: detourId,
          style: "dotted",
          label: "detour",
        });
      }
    }
  }

  const lastId = openFrontier[0];
  const updatedNodes = nodes.map((n) =>
    n.id === lastId && (n.kind === "checkpoint" || n.kind === "branch")
      ? { ...n, status: "active" as const }
      : n,
  );

  const goalDepth = currentDepth + 1;
  const goalId = "node-goal";
  updatedNodes.push({
    id: goalId,
    label: shorten(conciseTopic, 28),
    kind: "goal",
    status: nodeCounter >= 4 ? "covered" : "upcoming",
    depth: goalDepth,
    lane: 0,
  });

  openFrontier.forEach((srcId, idx) => {
    edges.push({
      id: `edge-${srcId}-${goalId}-${idx}`,
      src: srcId,
      dst: goalId,
      style: nodeCounter >= 4 && idx === 0 ? "solid" : "dotted",
    });
  });

  return { nodes: updatedNodes, edges };
}
