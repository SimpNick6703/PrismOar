import { MAX_TOTAL_DIRECTORIES, type ExportFileEntry } from "./git-export-guard.js";
import {
  buildTreeObjects,
  encodeZlibStored,
  insertPathIntoTree,
  makeGitObject,
  packfileByteLength,
  validateAndSplitGitPath,
  validateGitBranchName,
  validateGitTimestampSec,
  writePackfileInto,
  writeZlibStored,
  type GitObject,
  type TreeDirNode,
} from "./git-pack-codec.js";
import { encodePktLine, parsePktLineLines } from "./git-pkt-line.js";
import { readBoundedResponseBytes, safeFetch } from "./outbound-fetch.js";

export { encodeZlibStored, parsePktLineLines, writeZlibStored };

const TEXT_ENCODER = new TextEncoder();
const ZERO_SHA = "0000000000000000000000000000000000000000";
const PUSH_TIMEOUT_MS = 20_000;
const MAX_RECEIVE_PACK_RESPONSE_BYTES = 64 * 1024;

function validateFilesBeforeBlobCreation(files: readonly ExportFileEntry[]): void {
  if (files.length === 0) {
    throw new Error("Git export must contain at least one file.");
  }
  const seenPaths = new Set<string>();
  const seenDirs = new Set<string>();
  for (const file of files) {
    const segments = validateAndSplitGitPath(file.path);
    const normalizedPath = segments.join("/");
    if (seenPaths.has(normalizedPath)) {
      throw new Error("Export contains duplicate file paths.");
    }
    if (seenDirs.has(normalizedPath)) {
      throw new Error("Export file collides with an existing directory.");
    }
    let dirPrefix = "";
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i];
      if (seg === undefined) continue;
      dirPrefix = dirPrefix.length === 0 ? seg : `${dirPrefix}/${seg}`;
      if (seenPaths.has(dirPrefix)) {
        throw new Error("Export path collides with an existing file.");
      }
      seenDirs.add(dirPrefix);
      if (seenDirs.size > MAX_TOTAL_DIRECTORIES) {
        throw new Error(`Export directory count exceeds maximum of ${MAX_TOTAL_DIRECTORIES}.`);
      }
    }
    seenPaths.add(normalizedPath);
  }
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
  readonly receivePackBody: Uint8Array<ArrayBuffer>;
  readonly packfile: Uint8Array<ArrayBuffer>;
}> {
  validateGitBranchName(params.branch);
  validateGitTimestampSec(params.timestampSec);
  validateFilesBeforeBlobCreation(params.files);

  const objectsBySha = new Map<string, GitObject>();
  const rootDir: TreeDirNode = { dirs: new Map(), files: new Map() };
  const dirCounter = { count: 0 };

  const blobs = await Promise.all(
    params.files.map((file) =>
      makeGitObject(3, file.contentBytes ?? TEXT_ENCODER.encode(file.content)),
    ),
  );
  for (let i = 0; i < params.files.length; i += 1) {
    const file = params.files[i];
    const blob = blobs[i];
    if (file === undefined || blob === undefined) {
      continue;
    }
    insertPathIntoTree(rootDir, file.path, blob, dirCounter);
    if (!objectsBySha.has(blob.shaHex)) {
      objectsBySha.set(blob.shaHex, blob);
    }
  }

  const rootTree = await buildTreeObjects(rootDir, objectsBySha);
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
  if (!objectsBySha.has(commitObj.shaHex)) {
    objectsBySha.set(commitObj.shaHex, commitObj);
  }

  const uniqueObjects = Array.from(objectsBySha.values());
  const refLine = `${ZERO_SHA} ${commitObj.shaHex} refs/heads/${params.branch}\0report-status\n`;
  const pktLine = encodePktLine(refLine);
  const packStart = pktLine.byteLength + 4;
  const totalBytes = packStart + packfileByteLength(uniqueObjects);
  const receivePackBody = new Uint8Array(new ArrayBuffer(totalBytes));
  receivePackBody.set(pktLine, 0);
  // "0000" flush packet (ASCII '0' = 0x30).
  receivePackBody[pktLine.byteLength] = 0x30;
  receivePackBody[pktLine.byteLength + 1] = 0x30;
  receivePackBody[pktLine.byteLength + 2] = 0x30;
  receivePackBody[pktLine.byteLength + 3] = 0x30;

  await writePackfileInto(receivePackBody, packStart, uniqueObjects);
  const packfile = receivePackBody.subarray(packStart);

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
      body: packed.receivePackBody,
      timeoutMs: PUSH_TIMEOUT_MS,
      fetchImpl,
    },
    async (response): Promise<void> => {
      if (!response.ok) {
        throw new Error(`Artifacts git-receive-pack failed with status ${response.status}.`);
      }
      const responseBytes = await readBoundedResponseBytes(
        response,
        MAX_RECEIVE_PACK_RESPONSE_BYTES,
      );
      const statusLines = parsePktLineLines(responseBytes);
      if (!statusLines.includes("unpack ok")) {
        throw new Error("Artifacts git-receive-pack did not report unpack ok.");
      }
      const ngExact = `ng refs/heads/${params.branch}`;
      const ngPrefix = `${ngExact} `;
      if (statusLines.some((line) => line === ngExact || line.startsWith(ngPrefix))) {
        throw new Error("Artifacts git-receive-pack rejected branch update.");
      }
      if (!statusLines.includes(`ok refs/heads/${params.branch}`)) {
        throw new Error("Artifacts git-receive-pack did not confirm branch update.");
      }
    },
  );

  return { commitSha: packed.commitSha };
}
