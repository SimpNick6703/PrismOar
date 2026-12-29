export type LearningModeId = "diagnose" | "guided_chat" | "quest";

export interface GraphNode {
  readonly id: string;
  readonly label: string;
  readonly kind: string;
}

export interface GraphEdge {
  readonly src: string;
  readonly dst: string;
  readonly label: string;
  readonly probability: number;
}

export interface GraphDefinition {
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
}

export interface BundleFile {
  readonly path: string;
  readonly content: string;
}

export interface CartridgeBundle {
  readonly id: string;
  readonly title: string;
  readonly mode: LearningModeId;
  readonly graph: GraphDefinition;
  readonly files: readonly BundleFile[];
}

export interface ValidationResult {
  readonly valid: boolean;
  readonly code?: string;
  readonly message?: string;
}

export const ALLOWED_LEARNING_MODES: readonly LearningModeId[] = [
  "diagnose",
  "guided_chat",
  "quest",
];

export const ALLOWED_DOC_EXTENSIONS: readonly string[] = [
  ".md",
  ".json",
  ".txt",
  ".log",
  ".diff",
];

export const LIMITS = {
  maxFileBytes: 262_144,
  maxBundleBytes: 5_242_880,
  maxNodes: 100,
  maxEdges: 300,
  maxDiffLines: 500,
  maxExportLines: 2_000,
} as const;

export const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;
const BLANK_ONLY_PATTERN = /^[\s\ufeff]*$/;
export const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const UTF8_ENCODER = new TextEncoder();

function isBlankText(value: string): boolean {
  return BLANK_ONLY_PATTERN.test(value);
}

function hasControlChar(value: string): boolean {
  return CONTROL_CHAR_PATTERN.test(value);
}

function ok(): ValidationResult {
  return { valid: true };
}

function fail(code: string, message: string): ValidationResult {
  return { valid: false, code, message };
}

function getExtension(filePath: string): string {
  const lastSlash = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  const base = filePath.slice(lastSlash + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) {
    return "";
  }
  return base.slice(dot).toLowerCase();
}

/**
 * Counts logical lines across LF and CRLF inputs.
 *
 * Example:
 * ```ts
 * countLines("a\r\nb\n"); // 2
 * ```
 */
export function countLines(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const withoutTrailing = normalized.endsWith("\n")
    ? normalized.slice(0, -1)
    : normalized;
  if (withoutTrailing.length === 0) {
    return 0;
  }
  return withoutTrailing.split("\n").length;
}

/**
 * Validates that a relative document path stays within the allow-listed
 * text/doc extensions and contains no traversal sequences.
 *
 * Example:
 * ```ts
 * validateSafeDocPath("nodes/root-cause.md"); // { valid: true }
 * ```
 */
export function validateSafeDocPath(filePath: string): ValidationResult {
  if (isBlankText(filePath)) {
    return fail("INVALID_PATH", "File path cannot be empty.");
  }
  if (filePath.includes("\0") || hasControlChar(filePath)) {
    return fail("PATH_TRAVERSAL", "Control characters are forbidden in file paths.");
  }
  if (filePath.startsWith("/") || filePath.startsWith("\\") || /^[A-Za-z]:/.test(filePath)) {
    return fail("PATH_TRAVERSAL", "Absolute paths are forbidden.");
  }
  if (filePath.includes("\\")) {
    return fail("PATH_TRAVERSAL", "Backslashes are forbidden in bundle paths.");
  }
  const segments = filePath.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === ".." || !SAFE_SEGMENT_PATTERN.test(segment)) {
      return fail("PATH_TRAVERSAL", "Path contains invalid or traversal segments.");
    }
  }
  const ext = getExtension(filePath);
  if (!ALLOWED_DOC_EXTENSIONS.includes(ext)) {
    return fail("DISALLOWED_EXTENSION", `Extension "${ext || "(none)"}" is not permitted.`);
  }
  return ok();
}

type FileEntryValidationOutcome =
  | {
      readonly valid: true;
      readonly byteLength: number;
      readonly lineCount?: number;
    }
  | {
      readonly valid: false;
      readonly result: ValidationResult;
    };

function validateFileEntryWithMetrics(entry: BundleFile): FileEntryValidationOutcome {
  const pathResult = validateSafeDocPath(entry.path);
  if (!pathResult.valid) {
    return { valid: false, result: pathResult };
  }
  if (entry.content.includes("\0")) {
    return {
      valid: false,
      result: fail("BINARY_CONTENT", "Binary null bytes are not allowed in text files."),
    };
  }
  const byteLength = UTF8_ENCODER.encode(entry.content).byteLength;
  if (byteLength > LIMITS.maxFileBytes) {
    return {
      valid: false,
      result: fail("FILE_TOO_LARGE", `File exceeds ${LIMITS.maxFileBytes} bytes.`),
    };
  }
  if (getExtension(entry.path) === ".diff") {
    const lineCount = countLines(entry.content);
    if (lineCount > LIMITS.maxDiffLines) {
      return {
        valid: false,
        result: fail("DIFF_TOO_LONG", `Diff exceeds ${LIMITS.maxDiffLines} lines.`),
      };
    }
    return { valid: true, byteLength, lineCount };
  }
  return { valid: true, byteLength };
}

/**
 * Validates a single text/document entry for path safety, binary null bytes,
 * byte size limits, and diff line caps.
 *
 * Example:
 * ```ts
 * validateFileEntry({ path: "notes/a.md", content: "# Hello\n" });
 * ```
 */
export function validateFileEntry(entry: BundleFile): ValidationResult {
  const outcome = validateFileEntryWithMetrics(entry);
  if (!outcome.valid) {
    return outcome.result;
  }
  return ok();
}

/**
 * Validates graph node/edge caps, uniqueness, edge endpoints, probabilities, and acyclicity.
 *
 * Example:
 * ```ts
 * validateGraph({ nodes: [{ id: "a", label: "A", kind: "start" }], edges: [] });
 * ```
 */
export function validateGraph(graph: GraphDefinition): ValidationResult {
  if (graph.nodes.length === 0) {
    return fail("EMPTY_GRAPH", "Graph must contain at least one node.");
  }
  if (graph.nodes.length > LIMITS.maxNodes) {
    return fail("TOO_MANY_NODES", `Graph exceeds ${LIMITS.maxNodes} nodes.`);
  }
  if (graph.edges.length > LIMITS.maxEdges) {
    return fail("TOO_MANY_EDGES", `Graph exceeds ${LIMITS.maxEdges} edges.`);
  }

  const nodeIds = new Set<string>();
  const adjacency = new Map<string, string[]>();
  for (const node of graph.nodes) {
    if (isBlankText(node.id) || hasControlChar(node.id) || nodeIds.has(node.id)) {
      return fail("INVALID_NODE_ID", `Invalid or duplicate node ID "${node.id}".`);
    }
    nodeIds.add(node.id);
    adjacency.set(node.id, []);
  }

  for (const edge of graph.edges) {
    if (!nodeIds.has(edge.src) || !nodeIds.has(edge.dst)) {
      return fail("DANGLING_EDGE", `Edge "${edge.src}" -> "${edge.dst}" references a missing node.`);
    }
    if (!Number.isFinite(edge.probability) || edge.probability < 0 || edge.probability > 1) {
      return fail("INVALID_PROBABILITY", "Edge probability must be within [0, 1].");
    }
    const list = adjacency.get(edge.src);
    if (list !== undefined) {
      list.push(edge.dst);
    }
  }

  // Iterative three-color DFS cycle check to avoid recursion limits.
  const color = new Map<string, 0 | 1 | 2>();
  for (const startId of nodeIds) {
    if ((color.get(startId) ?? 0) !== 0) {
      continue;
    }
    const stack: Array<{ id: string; nextIdx: number }> = [{ id: startId, nextIdx: 0 }];
    color.set(startId, 1);

    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top === undefined) {
        break;
      }
      const neighbors = adjacency.get(top.id) ?? [];
      if (top.nextIdx >= neighbors.length) {
        color.set(top.id, 2);
        stack.pop();
        continue;
      }
      const nextId = neighbors[top.nextIdx];
      top.nextIdx += 1;
      if (nextId === undefined) {
        continue;
      }
      const nextColor = color.get(nextId) ?? 0;
      if (nextColor === 1) {
        return fail("CYCLE_DETECTED", `Cycle detected involving node "${nextId}".`);
      }
      if (nextColor === 0) {
        color.set(nextId, 1);
        stack.push({ id: nextId, nextIdx: 0 });
      }
    }
  }

  return ok();
}

/**
 * Validates an entire cartridge bundle including graph structure, file rules,
 * total byte cap, and total exported line cap.
 *
 * Example:
 * ```ts
 * validateBundle(starterBundle);
 * ```
 */
export function validateBundle(bundle: CartridgeBundle): ValidationResult {
  if (
    isBlankText(bundle.id) ||
    hasControlChar(bundle.id) ||
    isBlankText(bundle.title) ||
    hasControlChar(bundle.title)
  ) {
    return fail("INVALID_METADATA", "Bundle id and title are required.");
  }
  if (!ALLOWED_LEARNING_MODES.includes(bundle.mode)) {
    return fail("INVALID_MODE", `Unsupported learning mode "${String(bundle.mode)}".`);
  }
  const graphResult = validateGraph(bundle.graph);
  if (!graphResult.valid) {
    return graphResult;
  }

  const seenPaths = new Set<string>();
  let totalBytes = 0;
  let totalLines = 0;

  for (const file of bundle.files) {
    if (seenPaths.has(file.path)) {
      return fail("DUPLICATE_PATH", `Duplicate bundle path "${file.path}".`);
    }
    seenPaths.add(file.path);

    const fileOutcome = validateFileEntryWithMetrics(file);
    if (!fileOutcome.valid) {
      return fileOutcome.result;
    }
    totalBytes += fileOutcome.byteLength;
    if (totalBytes > LIMITS.maxBundleBytes) {
      return fail("BUNDLE_TOO_LARGE", `Bundle exceeds ${LIMITS.maxBundleBytes} bytes.`);
    }
    totalLines += fileOutcome.lineCount ?? countLines(file.content);
    if (totalLines > LIMITS.maxExportLines) {
      return fail("EXPORT_TOO_MANY_LINES", `Export exceeds ${LIMITS.maxExportLines} total lines.`);
    }
  }

  return ok();
}
