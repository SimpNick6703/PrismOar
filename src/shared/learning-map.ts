import {
  shorten,
  type LearningEdge,
  type LearningMap,
  type LearningNode,
  type MapMessageInput,
} from "./learning-map-types.js";

export type {
  LearningEdge,
  LearningMap,
  LearningNode,
  LearningNodeKind,
  MapMessageInput,
} from "./learning-map-types.js";
export { buildStarterLearningMap } from "./learning-map-starter.js";

const MAX_CONTENT_NODES = 18;
const MAX_DETOUR_NODES = 4;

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

function addAnchorToken(
  token: string,
  anchorTokens: Set<string>,
  anchorPrefixes: Set<string>,
): void {
  anchorTokens.add(token);
  if (token.length >= 4) {
    anchorPrefixes.add(token.slice(0, 4));
  }
}

function hasOverlap(
  a: ReadonlySet<string>,
  anchorTokens: ReadonlySet<string>,
  anchorPrefixes: ReadonlySet<string>,
): boolean {
  for (const token of a) {
    if (anchorTokens.has(token)) {
      return true;
    }
    if (token.length >= 4 && anchorPrefixes.has(token.slice(0, 4))) {
      return true;
    }
  }
  return false;
}

function extractSummarySentence(rawLine: string): string {
  const cleaned = rawLine
    .replace(/^(?:\d+\.|[-*])\s+/, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
  if (cleaned.length < 8 || cleaned.startsWith("|") || cleaned.startsWith("#")) {
    return "";
  }
  const sentenceMatch = /^([^.!?]+[.!?])/.exec(cleaned);
  const candidate = sentenceMatch?.[1] ?? cleaned;
  return shorten(candidate, 160);
}

function extractSections(
  markdown: string,
): Array<{ title: string; summary: string; branches: string[] }> {
  const sections: Array<{ title: string; summary: string; branches: string[] }> = [];
  const lines = markdown.split(/\r?\n/);

  let current: { title: string; summary: string; branches: string[] } | null = null;
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (fenceChar === null) {
      const backtickOpen = /^(`{3,})[^`]*$/.exec(line);
      if (backtickOpen !== null && backtickOpen[1] !== undefined) {
        fenceChar = "`";
        fenceLen = backtickOpen[1].length;
        continue;
      }
      const tildeOpen = /^(~{3,}).*$/.exec(line);
      if (tildeOpen !== null && tildeOpen[1] !== undefined) {
        fenceChar = "~";
        fenceLen = tildeOpen[1].length;
        continue;
      }
    } else {
      const closeMatch =
        fenceChar === "`" ? /^(`{3,})\s*$/.exec(line) : /^(~{3,})\s*$/.exec(line);
      if (closeMatch !== null && closeMatch[1] !== undefined && closeMatch[1].length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    const headingMatch = /^#{2,3}\s+(.+)$/.exec(line);
    if (headingMatch !== null && headingMatch[1] !== undefined) {
      const cleanTitle = headingMatch[1].replace(/[*`?:.]+$/g, "").replace(/\*\*/g, "").trim();
      if (cleanTitle.length >= 3) {
        current = { title: cleanTitle, summary: "", branches: [] };
        sections.push(current);
      }
      continue;
    }
    if (current !== null) {
      if (current.summary.length === 0 && line.length > 0) {
        current.summary = extractSummarySentence(line);
      }
      if (current.branches.length < 4) {
        const boldBullet = /^(?:\d+\.|[-*])\s+\*\*([^*]+)\*\*/.exec(line);
        if (boldBullet !== null && boldBullet[1] !== undefined) {
          const label = boldBullet[1].replace(/[:.,]+$/g, "").trim();
          if (label.length >= 2 && label.length <= 64 && !current.branches.includes(label)) {
            current.branches.push(label);
          }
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
  const anchorTokens = new Set<string>();
  const anchorPrefixes = new Set<string>();
  for (const tok of significantTokens(cleanTopic)) {
    addAnchorToken(tok, anchorTokens, anchorPrefixes);
  }

  const nodes: LearningNode[] = [
    { id: "node-start", label: "Start", kind: "start", status: "covered", depth: 0, lane: 0 },
  ];
  const edges: LearningEdge[] = [];

  let openFrontier: string[] = ["node-start"];
  let currentDepth = 0;
  let nodeCounter = 0;
  let detourCounter = 0;
  const usedDetourDepths = new Set<number>();
  const seenLabels = new Set<string>();

  for (const msg of messages) {
    if (nodeCounter >= MAX_CONTENT_NODES && detourCounter >= MAX_DETOUR_NODES) {
      break;
    }
    if (msg.role === "assistant") {
      if (nodeCounter >= MAX_CONTENT_NODES) {
        continue;
      }
      const sections = extractSections(msg.text);
      for (const sec of sections) {
        if (nodeCounter >= MAX_CONTENT_NODES) {
          break;
        }
        const key = sec.title.toLowerCase();
        if (seenLabels.has(key)) {
          continue;
        }
        seenLabels.add(key);
        nodeCounter += 1;
        currentDepth += 1;
        const cpId = `node-cp-${nodeCounter}`;
        for (const tok of significantTokens(sec.title)) {
          addAnchorToken(tok, anchorTokens, anchorPrefixes);
        }

        nodes.push({
          id: cpId,
          label: shorten(sec.title),
          fullLabel: shorten(sec.title, 120),
          ...(sec.summary.length > 0 ? { summary: sec.summary } : {}),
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

        if (sec.branches.length >= 2 && nodeCounter + sec.branches.length <= MAX_CONTENT_NODES) {
          const branchDepth = currentDepth + 1;
          const nextFrontier: string[] = [];
          const half = (sec.branches.length - 1) / 2;
          sec.branches.forEach((branchLabel, bi) => {
            nodeCounter += 1;
            const brId = `node-br-${nodeCounter}`;
            for (const tok of significantTokens(branchLabel)) {
              addAnchorToken(tok, anchorTokens, anchorPrefixes);
            }
            nodes.push({
              id: brId,
              label: shorten(branchLabel, 22),
              fullLabel: shorten(branchLabel, 120),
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
      if (nodeCounter === 0 || detourCounter >= MAX_DETOUR_NODES) {
        continue;
      }
      let isOffTopic: boolean;
      if (msg.offTopic !== undefined) {
        isOffTopic = msg.offTopic;
      } else if (anchorTokens.size === 0) {
        continue;
      } else {
        const msgTokens = significantTokens(msg.text);
        isOffTopic =
          msgTokens.size >= 2 && !hasOverlap(msgTokens, anchorTokens, anchorPrefixes);
      }
      if (isOffTopic) {
        detourCounter += 1;
        const detourId = `node-detour-${detourCounter}`;
        const parentId = openFrontier[0] ?? "node-start";
        let detourDepth = Math.max(1, currentDepth);
        while (usedDetourDepths.has(detourDepth)) {
          detourDepth += 1;
        }
        usedDetourDepths.add(detourDepth);
        nodes.push({
          id: detourId,
          label: shorten(msg.text, 22),
          fullLabel: shorten(msg.text, 120),
          summary: shorten(msg.text, 160),
          kind: "detour",
          status: "active",
          depth: detourDepth,
          lane: 2,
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

  let maxMainLane = 0;
  for (const n of nodes) {
    if (n.kind !== "detour" && n.lane > maxMainLane) {
      maxMainLane = n.lane;
    }
  }
  const detourLane = Math.max(1.5, maxMainLane + 1);

  const lastId = openFrontier[0];
  const updatedNodes = nodes.map((n) => {
    if (n.kind === "detour") {
      return { ...n, lane: detourLane };
    }
    return n.id === lastId && (n.kind === "checkpoint" || n.kind === "branch")
      ? { ...n, status: "active" as const }
      : n;
  });

  let maxDepth = currentDepth;
  for (const n of updatedNodes) {
    if (n.depth > maxDepth) {
      maxDepth = n.depth;
    }
  }
  const goalDepth = maxDepth + 1;
  const goalId = "node-goal";
  updatedNodes.push({
    id: goalId,
    label: shorten(conciseTopic, 28),
    fullLabel: shorten(conciseTopic, 120),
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
