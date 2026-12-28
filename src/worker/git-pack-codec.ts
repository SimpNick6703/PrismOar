import { CONTROL_CHAR_PATTERN } from "../shared/cartridge-schema.js";
import { MAX_PATH_DEPTH, MAX_TOTAL_DIRECTORIES } from "./git-export-guard.js";

const TEXT_ENCODER = new TextEncoder();
const MAX_TREE_OBJECTS = MAX_TOTAL_DIRECTORIES + 1;
const MAX_STORED_BLOCK_LEN = 65_535;
const MOD_ADLER = 65_521;
const ADLER_NMAX = 5_552;
const FORBIDDEN_BRANCH_CHARS = /[\s~^:?*[\]\\]/;

export interface GitObject {
  readonly type: 1 | 2 | 3; // 1=commit, 2=tree, 3=blob
  readonly content: Uint8Array<ArrayBuffer>;
  readonly shaHex: string;
  readonly shaBytes: Uint8Array<ArrayBuffer>;
}

export interface TreeDirNode {
  readonly dirs: Map<string, TreeDirNode>;
  readonly files: Map<string, GitObject>;
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const p of parts) {
    total += p.byteLength;
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

export function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return hex;
}

export function uint32Be(value: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(4));
  new DataView(buf.buffer).setUint32(0, value >>> 0, false);
  return buf;
}

export async function sha1Bytes(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const digest = await crypto.subtle.digest("SHA-1", data);
  return new Uint8Array(digest);
}

export async function makeGitObject(
  type: 1 | 2 | 3,
  content: Uint8Array<ArrayBuffer>,
): Promise<GitObject> {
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

function adler32(data: Uint8Array): { readonly s1: number; readonly s2: number } {
  let s1 = 1;
  let s2 = 0;
  let offset = 0;
  const len = data.byteLength;
  while (offset < len) {
    const end = Math.min(offset + ADLER_NMAX, len);
    for (let i = offset; i < end; i += 1) {
      s1 += data[i] ?? 0;
      s2 += s1;
    }
    s1 %= MOD_ADLER;
    s2 %= MOD_ADLER;
    offset = end;
  }
  return { s1, s2 };
}

/**
 * Encodes bytes as an RFC 1950 zlib stream containing RFC 1951 uncompressed
 * stored blocks (BTYPE=00, up to 65,535 bytes each) and an Adler-32 trailer.
 */
export function encodeZlibStored(data: Uint8Array): Uint8Array<ArrayBuffer> {
  const numBlocks = data.byteLength === 0 ? 1 : Math.ceil(data.byteLength / MAX_STORED_BLOCK_LEN);
  const out = new Uint8Array(new ArrayBuffer(2 + numBlocks * 5 + data.byteLength + 4));

  // RFC 1950 zlib header: CMF=0x78 (deflate, 32K window), FLG=0x01 (FCHECK valid, no dict).
  out[0] = 0x78;
  out[1] = 0x01;

  let outOffset = 2;
  let srcOffset = 0;
  for (let blockIdx = 0; blockIdx < numBlocks; blockIdx += 1) {
    const isFinal = blockIdx === numBlocks - 1;
    const blockLen = Math.min(MAX_STORED_BLOCK_LEN, data.byteLength - srcOffset);
    const nlen = (~blockLen) & 0xffff;

    out[outOffset] = isFinal ? 0x01 : 0x00;
    out[outOffset + 1] = blockLen & 0xff;
    out[outOffset + 2] = (blockLen >>> 8) & 0xff;
    out[outOffset + 3] = nlen & 0xff;
    out[outOffset + 4] = (nlen >>> 8) & 0xff;
    outOffset += 5;

    if (blockLen > 0) {
      out.set(data.subarray(srcOffset, srcOffset + blockLen), outOffset);
      outOffset += blockLen;
      srcOffset += blockLen;
    }
  }

  const { s1, s2 } = adler32(data);
  out[outOffset] = (s2 >>> 8) & 0xff;
  out[outOffset + 1] = s2 & 0xff;
  out[outOffset + 2] = (s1 >>> 8) & 0xff;
  out[outOffset + 3] = s1 & 0xff;
  return out;
}

export function encodePackObjectHeader(type: 1 | 2 | 3, size: number): Uint8Array<ArrayBuffer> {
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
  const out = new Uint8Array(new ArrayBuffer(bytes.length));
  out.set(bytes);
  return out;
}

/**
 * Validates that a Git commit timestamp is a non-negative safe integer in seconds.
 */
export function validateGitTimestampSec(timestampSec: number): void {
  if (!Number.isSafeInteger(timestampSec) || timestampSec < 0) {
    throw new Error("Invalid Git commit timestamp: must be a non-negative safe integer.");
  }
}

/**
 * Validates a Git branch name against git-check-ref-format safety rules.
 */
export function validateGitBranchName(branch: string): void {
  if (
    branch.length === 0 ||
    CONTROL_CHAR_PATTERN.test(branch) ||
    FORBIDDEN_BRANCH_CHARS.test(branch) ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch === "@" ||
    branch.includes("//") ||
    branch.includes("..") ||
    branch.includes("@{")
  ) {
    throw new Error("Invalid Git branch name.");
  }
  const segments = branch.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg.startsWith(".") || seg.endsWith(".lock")) {
      throw new Error("Invalid Git branch name.");
    }
  }
}

/**
 * Validates a relative Git export file path and returns its path segments.
 */
export function validateAndSplitGitPath(path: string): readonly string[] {
  if (
    path.length === 0 ||
    CONTROL_CHAR_PATTERN.test(path) ||
    path.includes("\\") ||
    path.startsWith("/") ||
    path.endsWith("/")
  ) {
    throw new Error("Invalid Git export file path.");
  }
  const segments = path.split("/");
  if (segments.length > MAX_PATH_DEPTH) {
    throw new Error(`Export path depth exceeds maximum of ${MAX_PATH_DEPTH} segments.`);
  }
  for (const seg of segments) {
    if (
      seg.length === 0 ||
      seg === "." ||
      seg === ".." ||
      seg.toLowerCase() === ".git"
    ) {
      throw new Error("Invalid Git export path segment.");
    }
  }
  return segments;
}

export function insertPathIntoTree(
  root: TreeDirNode,
  path: string,
  blob: GitObject,
  dirCounter: { count: number },
): void {
  const segments = validateAndSplitGitPath(path);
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
    if (current.files.has(leaf)) {
      throw new Error("Export contains duplicate file paths.");
    }
    current.files.set(leaf, blob);
  }
}

export async function buildTreeObjects(
  rootDir: TreeDirNode,
  objectsBySha: Map<string, GitObject>,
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
    if (!objectsBySha.has(treeObj.shaHex)) {
      objectsBySha.set(treeObj.shaHex, treeObj);
    }
    builtTrees.set(frame.node, treeObj);
  }

  const rootTree = builtTrees.get(rootDir);
  if (rootTree === undefined) {
    throw new Error("Failed to construct root Git tree object.");
  }
  return rootTree;
}

export async function encodePackfile(
  uniqueObjects: readonly GitObject[],
): Promise<Uint8Array<ArrayBuffer>> {
  const packParts: Uint8Array[] = [
    TEXT_ENCODER.encode("PACK"),
    uint32Be(2),
    uint32Be(uniqueObjects.length),
  ];
  for (const obj of uniqueObjects) {
    packParts.push(encodePackObjectHeader(obj.type, obj.content.byteLength));
    packParts.push(encodeZlibStored(obj.content));
  }
  const packBody = concatBytes(packParts);
  const trailer = await sha1Bytes(packBody);
  return concatBytes([packBody, trailer]);
}
