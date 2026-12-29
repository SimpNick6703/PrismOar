import type { GraphDefinition } from "./cartridge-schema.js";
import {
  shorten,
  type LearningEdge,
  type LearningMap,
  type LearningNode,
  type LearningNodeKind,
} from "./learning-map-types.js";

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

function clampProbability(raw: number): number {
  if (!Number.isFinite(raw)) {
    return 0;
  }
  return Math.min(1, Math.max(0, raw));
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
      probability: clampProbability(edge.probability),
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
    const cleanLabel = node.label.trim().replace(/\s+/g, " ");
    return {
      id: node.id,
      label: shorten(cleanLabel, 28),
      fullLabel: shorten(cleanLabel, 120),
      kind,
      status,
      depth,
      lane: laneById.get(node.id) ?? 0,
    };
  });

  // Filter dangling edges first, clamp probabilities, and find max probability per source.
  const validEdges: Array<{
    readonly idx: number;
    readonly src: string;
    readonly dst: string;
    readonly label: string;
    readonly probability: number;
  }> = [];
  const maxProbBySrc = new Map<string, number>();

  graph.edges.forEach((edge, idx) => {
    if (!nodeIds.has(edge.src) || !nodeIds.has(edge.dst)) {
      return;
    }
    const probability = clampProbability(edge.probability);
    validEdges.push({ idx, src: edge.src, dst: edge.dst, label: edge.label, probability });
    const prev = maxProbBySrc.get(edge.src) ?? -1;
    if (probability > prev) {
      maxProbBySrc.set(edge.src, probability);
    }
  });

  const edges: LearningEdge[] = validEdges.map((edge) => {
    const pct = Math.round(edge.probability * 100);
    const maxProb = maxProbBySrc.get(edge.src) ?? 0;
    const isPrimary = edge.probability >= maxProb;
    return {
      id: `starter-edge-${edge.src}-${edge.dst}-${edge.idx}`,
      src: edge.src,
      dst: edge.dst,
      style: isPrimary ? "solid" : "dotted",
      label: `${shorten(edge.label, 24)} (${pct}%)`,
    };
  });

  return { nodes, edges };
}
