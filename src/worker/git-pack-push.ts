import {
  MAX_PATH_DEPTH,
  MAX_TOTAL_DIRECTORIES,
  type ExportFileEntry,
} from "./git-export-guard.js";
import { safeFetch } from "./outbound-fetch.js";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const ZERO_SHA = "0000000000000000000000000000000000000000";
const PUSH_TIMEOUT_MS = 20_000;
const MAX_TREE_OBJECTS = MAX_TOTAL_DIRECTORIES + 1;

interface GitObject {
  readonly type: 1 | 2 | 3; // 1=commit, 2=tree, 3=blob
  readonly content: Uint8Array;
  readonly shaHex: string;
  readonly shaBytes: Uint8Array;
}

interface TreeDirNode {
  readonly dirs: Map<string, TreeDirNode>;
  readonly files: Map<string, GitObject>;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) {
    total += p.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return hex;
}

function uint32Be(value: number): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, value >>> 0, false);
  return buf;
}

async function sha1Bytes(data: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const digest = await crypto.subtle.digest("SHA-1", copy);
  return new Uint8Array(digest);
}

async function makeGitObject(type: 1 | 2 | 3, content: Uint8Array): Promise<GitObject> {
  const typeName = type === 1 ? "commit" : type === 2 ? "tree" : "blob";
  const header = TEXT_ENCODER.encode(`${typeName} ${content.byteLength}\0`);
  const full = concatBytes([header, content]);
  const digest = await sha1Bytes(full);
  return {
    type,
    content,
    shaBytes: digest,
    shaHex: toHex(digest),
  };
}

async function deflateZlib(data: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const stream = new Blob([copy]).stream().pipeThrough(new CompressionStream("deflate"));
  const compressed = await new Response(stream).arrayBuffer();
  return new Uint8Array(compressed);
}

function encodePackObjectHeader(type: 1 | 2 | 3, size: number): Uint8Array {
  const bytes: number[] = [];
  let remaining = size;
  let byte = ((type & 0x07) << 4) | (remaining & 0x0f);
  remaining = Math.floor(remaining / 16);
  if (remaining > 0) {
    byte |= 0x80;
  }
  bytes.push(byte);
  while (remaining > 0) {
    let next = remaining & 0x7f;
    remaining = Math.floor(remaining / 128);
    if (remaining > 0) {
      next |= 0x80;
    }
    bytes.push(next);
  }
  return new Uint8Array(bytes);
}

function encodePktLine(payload: string): Uint8Array {
  const data = TEXT_ENCODER.encode(payload);
  const lenHex = (data.byteLength + 4).toString(16).padStart(4, "0");
  return concatBytes([TEXT_ENCODER.encode(lenHex), data]);
}

function insertPathIntoTree(
  root: TreeDirNode,
  path: string,
  blob: GitObject,
  dirCounter: { count: number },
): void {
  const segments = path.split("/").filter((s) => s.length > 0);
  if (segments.length === 0) {
    throw new Error("Invalid empty file path in export.");
  }
  if (segments.length > MAX_PATH_DEPTH) {
    throw new Error(`Export path depth exceeds maximum of ${MAX_PATH_DEPTH} segments.`);
  }
  let current = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    if (seg === undefined) continue;
    if (current.files.has(seg)) {
      throw new Error("Export path collides with an existing file.");
    }
    let child = current.dirs.get(seg);
    if (child === undefined) {
      dirCounter.count += 1;
      if (dirCounter.count > MAX_TOTAL_DIRECTORIES) {
        throw new Error(`Export directory count exceeds maximum of ${MAX_TOTAL_DIRECTORIES}.`);
      }
      child = { dirs: new Map(), files: new Map() };
      current.dirs.set(seg, child);
    }
    current = child;
  }
  const leaf = segments[segments.length - 1];
  if (leaf !== undefined) {
    if (current.dirs.has(leaf)) {
      throw new Error("Export file collides with an existing directory.");
    }
    current.files.set(leaf, blob);
  }
}

async function buildTreeObjects(
  rootDir: TreeDirNode,
  objects: GitObject[],
): Promise<GitObject> {
  interface SortableEntry {
    readonly sortKey: string;
    readonly mode: string;
    readonly name: string;
    readonly shaBytes: Uint8Array;
  }
  interface TraversalFrame {
    readonly node: TreeDirNode;
    visited: boolean;
  }

  const builtTrees = new Map<TreeDirNode, GitObject>();
  const stack: TraversalFrame[] = [{ node: rootDir, visited: false }];
  let treeObjectCount = 0;

  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame === undefined) {
      break;
    }

    if (!frame.visited) {
      frame.visited = true;
      const children = Array.from(frame.node.dirs.values());
      for (let i = children.length - 1; i >= 0; i -= 1) {
        const subDir = children[i];
        if (subDir !== undefined) {
          stack.push({ node: subDir, visited: false });
        }
      }
      continue;
    }

    stack.pop();
    treeObjectCount += 1;
    if (treeObjectCount > MAX_TREE_OBJECTS) {
      throw new Error(`Git tree object count exceeds maximum of ${MAX_TREE_OBJECTS}.`);
    }

    const entries: SortableEntry[] = [];
    for (const [name, blob] of frame.node.files.entries()) {
      entries.push({
        sortKey: name,
        mode: "100644",
        name,
        shaBytes: blob.shaBytes,
      });
    }
    for (const [name, subDir] of frame.node.dirs.entries()) {
      const subTree = builtTrees.get(subDir);
      if (subTree === undefined) {
        throw new Error(`Missing built Git tree object for directory "${name}".`);
      }
      entries.push({
        sortKey: `${name}/`,
        mode: "40000",
        name,
        shaBytes: subTree.shaBytes,
      });
    }
    // Git sorts tree entries strictly by UTF-8 bytes with "/" appended to directories.
    entries.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));

    const chunks: Uint8Array[] = [];
    for (const entry of entries) {
      chunks.push(TEXT_ENCODER.encode(`${entry.mode} ${entry.name}\0`));
      chunks.push(entry.shaBytes);
    }
    const treeObj = await makeGitObject(2, concatBytes(chunks));
    objects.push(treeObj);
    builtTrees.set(frame.node, treeObj);
  }

  const rootTree = builtTrees.get(rootDir);
  if (rootTree === undefined) {
    throw new Error("Failed to construct root Git tree object.");
  }
  return rootTree;
}

/**
 * Builds a single-commit Git packfile v2 and Smart HTTP v1 receive-pack body
 * from validated text files (zero external dependencies).
 */
export async function buildInitialCommitReceivePack(params: {
  readonly files: readonly ExportFileEntry[];
  readonly branch: string;
  readonly message: string;
  readonly timestampSec: number;
}): Promise<{
  readonly commitSha: string;
  readonly receivePackBody: Uint8Array;
  readonly packfile: Uint8Array;
}> {
  const objects: GitObject[] = [];
  const rootDir: TreeDirNode = { dirs: new Map(), files: new Map() };
  const dirCounter = { count: 0 };

  for (const file of params.files) {
    const blob = await makeGitObject(3, TEXT_ENCODER.encode(file.content));
    objects.push(blob);
    insertPathIntoTree(rootDir, file.path, blob, dirCounter);
  }

  const rootTree = await buildTreeObjects(rootDir, objects);
  const safeMessage = params.message.replace(/\r?\n/g, " ").trim() || "PrismOar thread snapshot";
  const commitText = [
    `tree ${rootTree.shaHex}`,
    `author PrismOar <snapshot@prismoar.invalid> ${params.timestampSec} +0000`,
    `committer PrismOar <snapshot@prismoar.invalid> ${params.timestampSec} +0000`,
    "",
    safeMessage,
    "",
  ].join("\n");
  const commitObj = await makeGitObject(1, TEXT_ENCODER.encode(commitText));
  objects.push(commitObj);

  const packParts: Uint8Array[] = [
    TEXT_ENCODER.encode("PACK"),
    uint32Be(2),
    uint32Be(objects.length),
  ];
  for (const obj of objects) {
    packParts.push(encodePackObjectHeader(obj.type, obj.content.byteLength));
    packParts.push(await deflateZlib(obj.content));
  }
  const packBody = concatBytes(packParts);
  const trailer = await sha1Bytes(packBody);
  const packfile = concatBytes([packBody, trailer]);

  const refLine = `${ZERO_SHA} ${commitObj.shaHex} refs/heads/${params.branch}\0report-status\n`;
  const receivePackBody = concatBytes([
    encodePktLine(refLine),
    TEXT_ENCODER.encode("0000"),
    packfile,
  ]);

  return {
    commitSha: commitObj.shaHex,
    receivePackBody,
    packfile,
  };
}

/**
 * Pushes an initial commit directly to a Cloudflare Artifacts Git remote using
 * Smart HTTP v1 `git-receive-pack` with Bearer token authentication.
 */
export async function pushInitialCommitToArtifacts(
  params: {
    readonly remoteUrl: string;
    readonly writeToken: string;
    readonly branch: string;
    readonly files: readonly ExportFileEntry[];
    readonly message: string;
    readonly timestampSec?: number | undefined;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<{ readonly commitSha: string }> {
  const packed = await buildInitialCommitReceivePack({
    files: params.files,
    branch: params.branch,
    message: params.message,
    timestampSec: params.timestampSec ?? Math.floor(Date.now() / 1000),
  });

  const baseRemote = params.remoteUrl.replace(/\/+$/, "");
  const receiveUrl = `${baseRemote}/git-receive-pack`;

  await safeFetch(
    receiveUrl,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${params.writeToken}`,
        "Content-Type": "application/x-git-receive-pack-request",
        Accept: "application/x-git-receive-pack-result",
      },
      body: packed.receivePackBody as BodyInit,
      timeoutMs: PUSH_TIMEOUT_MS,
      fetchImpl,
    },
    async (response): Promise<void> => {
      if (!response.ok) {
        throw new Error(`Artifacts git-receive-pack failed with status ${response.status}.`);
      }
      const resultText = TEXT_DECODER.decode(await response.arrayBuffer());
      if (!resultText.includes("unpack ok")) {
        throw new Error("Artifacts git-receive-pack did not report unpack ok.");
      }
      if (resultText.includes(`ng refs/heads/${params.branch}`)) {
        throw new Error("Artifacts git-receive-pack rejected branch update.");
      }
      if (!resultText.includes(`ok refs/heads/${params.branch}`)) {
        throw new Error("Artifacts git-receive-pack did not confirm branch update.");
      }
    },
  );

  return { commitSha: packed.commitSha };
}
