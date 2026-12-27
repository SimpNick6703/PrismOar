import type { GraphDefinition } from "./cartridge-schema.js";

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
  readonly offTopic?: boolean | undefined;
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
    if (nodeCounter >= 18 && detourCounter >= 4) {
      break;
    }
    if (msg.role === "assistant") {
      if (nodeCounter >= 18) {
        continue;
      }
      const sections = extractSections(msg.text);
      for (const sec of sections) {
        if (nodeCounter >= 18) {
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
              addAnchorToken(tok, anchorTokens, anchorPrefixes);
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
      if (nodeCounter === 0 || detourCounter >= 4) {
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

function mapStarterNodeKind(
  rawKind: string,
  depth: number,
  outDegree: number,
  nodesAtDepth: number,
): LearningNodeKind {
  const normalized = rawKind.trim().toLowerCase();
  if (depth === 0 || normalized === "start" || normalized === "symptom" || normalized === "prompt") {
    return "start";
  }
  if (normalized === "terminal" || normalized === "goal" || outDegree === 0) {
    return "goal";
  }
  if (normalized === "hypothesis" || normalized === "option" || nodesAtDepth > 1) {
    return "branch";
  }
  return "checkpoint";
}

/**
 * Deterministically converts a starter cartridge GraphDefinition into a
 * LearningMap with BFS depth, centered lane coordinates, mapped node kinds,
 * and probability-labeled edges.
 */
export function buildStarterLearningMap(graph: GraphDefinition): LearningMap {
  if (graph.nodes.length === 0) {
    return { nodes: [], edges: [] };
  }

  const nodeIds = new Set<string>(graph.nodes.map((n) => n.id));
  const inDegree = new Map<string, number>();
  const outDegree = new Map<string, number>();
  const outgoing = new Map<string, Array<{ dst: string; label: string; probability: number }>>();

  for (const node of graph.nodes) {
    inDegree.set(node.id, 0);
    outDegree.set(node.id, 0);
    outgoing.set(node.id, []);
  }

  for (const edge of graph.edges) {
    if (!nodeIds.has(edge.src) || !nodeIds.has(edge.dst)) {
      continue;
    }
    inDegree.set(edge.dst, (inDegree.get(edge.dst) ?? 0) + 1);
    outDegree.set(edge.src, (outDegree.get(edge.src) ?? 0) + 1);
    outgoing.get(edge.src)?.push({
      dst: edge.dst,
      label: edge.label,
      probability: edge.probability,
    });
  }

  // Kahn topological longest-path depth in O(V + E) from all zero in-degree roots.
  const remainingInDegree = new Map<string, number>(inDegree);
  const depthById = new Map<string, number>();
  const queue: string[] = [];
  const visited = new Set<string>();

  for (const node of graph.nodes) {
    if ((remainingInDegree.get(node.id) ?? 0) === 0) {
      depthById.set(node.id, 0);
      queue.push(node.id);
    }
  }

  let head = 0;
  while (head < queue.length) {
    const currentId = queue[head];
    head += 1;
    if (currentId === undefined) {
      continue;
    }
    visited.add(currentId);
    const currentDepth = depthById.get(currentId) ?? 0;
    const neighbors = outgoing.get(currentId) ?? [];
    for (const edge of neighbors) {
      const nextDepth = currentDepth + 1;
      const existing = depthById.get(edge.dst);
      if (existing === undefined || nextDepth > existing) {
        depthById.set(edge.dst, nextDepth);
      }
      const nextInDegree = (remainingInDegree.get(edge.dst) ?? 0) - 1;
      remainingInDegree.set(edge.dst, nextInDegree);
      if (nextInDegree === 0) {
        queue.push(edge.dst);
      }
    }
  }

  // Bounded single-visit fallback for cyclic components and nodes downstream of cycles.
  if (visited.size < graph.nodes.length) {
    const fallbackQueue: string[] = [];
    const queued = new Set<string>(visited);
    let fallbackHead = 0;

    const drainFallback = (): void => {
      while (fallbackHead < fallbackQueue.length) {
        const currentId = fallbackQueue[fallbackHead];
        fallbackHead += 1;
        if (currentId === undefined) {
          continue;
        }
        visited.add(currentId);
        const currentDepth = depthById.get(currentId) ?? 0;
        const neighbors = outgoing.get(currentId) ?? [];
        for (const edge of neighbors) {
          if (queued.has(edge.dst)) {
            continue;
          }
          const nextDepth = currentDepth + 1;
          const existing = depthById.get(edge.dst);
          if (existing === undefined || nextDepth > existing) {
            depthById.set(edge.dst, nextDepth);
          }
          queued.add(edge.dst);
          fallbackQueue.push(edge.dst);
        }
      }
    };

    // First process cycle entry nodes already reached from acyclic predecessors.
    for (const node of graph.nodes) {
      if (!queued.has(node.id) && depthById.has(node.id)) {
        queued.add(node.id);
        fallbackQueue.push(node.id);
      }
    }
    drainFallback();

    // Then seed any remaining pure-cycle components in declaration order.
    for (const node of graph.nodes) {
      if (!queued.has(node.id)) {
        depthById.set(node.id, 0);
        queued.add(node.id);
        fallbackQueue.push(node.id);
        drainFallback();
      }
    }
  }

  // Group nodes by depth in original declaration order and center lanes.
  const groupsByDepth = new Map<number, string[]>();
  for (const node of graph.nodes) {
    const d = depthById.get(node.id) ?? 0;
    const bucket = groupsByDepth.get(d);
    if (bucket !== undefined) {
      bucket.push(node.id);
    } else {
      groupsByDepth.set(d, [node.id]);
    }
  }

  const laneById = new Map<string, number>();
  for (const [, ids] of groupsByDepth) {
    const half = (ids.length - 1) / 2;
    ids.forEach((id, idx) => {
      laneById.set(id, idx - half);
    });
  }

  const nodes: LearningNode[] = graph.nodes.map((node) => {
    const depth = depthById.get(node.id) ?? 0;
    const nodesAtDepth = groupsByDepth.get(depth)?.length ?? 1;
    const out = outDegree.get(node.id) ?? 0;
    const kind = mapStarterNodeKind(node.kind, depth, out, nodesAtDepth);
    const status: LearningNode["status"] =
      kind === "start" ? "covered" : depth === 1 ? "active" : "upcoming";
    return {
      id: node.id,
      label: shorten(node.label, 28),
      kind,
      status,
      depth,
      lane: laneById.get(node.id) ?? 0,
    };
  });

  // Determine the highest-probability outgoing edge per source for solid styling.
  const maxProbBySrc = new Map<string, number>();
  for (const edge of graph.edges) {
    const prev = maxProbBySrc.get(edge.src) ?? -1;
    if (edge.probability > prev) {
      maxProbBySrc.set(edge.src, edge.probability);
    }
  }

  const edges: LearningEdge[] = [];
  graph.edges.forEach((edge, idx) => {
    if (!nodeIds.has(edge.src) || !nodeIds.has(edge.dst)) {
      return;
    }
    const pct = Math.round(edge.probability * 100);
    const maxProb = maxProbBySrc.get(edge.src) ?? 0;
    const isPrimary = edge.probability >= maxProb;
    edges.push({
      id: `starter-edge-${edge.src}-${edge.dst}-${idx}`,
      src: edge.src,
      dst: edge.dst,
      style: isPrimary ? "solid" : "dotted",
      label: `${shorten(edge.label, 24)} (${pct}%)`,
    });
  });

  return { nodes, edges };
}
