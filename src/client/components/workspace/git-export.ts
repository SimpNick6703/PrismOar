import type { LearningMap as LearningMapModel } from "../../../shared/learning-map.js";
import {
  parseBoolean,
  parseFiniteNumber,
  parseRecord,
  parseString,
} from "../../../shared/runtime-guards.js";
import { apiFetch, type ApiResult } from "../../api.js";
import type { WorkspaceMessage } from "../../workspace-state.js";

const MAX_FILES_PER_EXPORT = 20;
const MAX_LINES_PER_FILE = 500;
const MAX_BYTES_PER_FILE = 64 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024;
const TEXT_ENCODER = new TextEncoder();

export interface GitExportFile {
  readonly path: string;
  readonly content: string;
}

export type GitExportPrepareData =
  | { readonly changed: false; readonly contentSha256: string }
  | {
      readonly changed: true;
      readonly repoName: string;
      readonly branch: string;
      readonly contentSha256: string;
      readonly expiresAt: number;
      readonly status?: string | undefined;
      readonly headSha?: string | undefined;
      readonly remoteUrl?: string | undefined;
      readonly cloneToken?: string | undefined;
    };

export interface GitExportHeadData {
  readonly repoName: string;
  readonly headSha: string;
  readonly status: string;
}

export type GitSnapshotState =
  | {
      readonly kind: "prepared";
      readonly threadId: string;
      readonly repoName: string;
      readonly branch: string;
      readonly contentSha256: string;
      readonly expiresAt: number;
      readonly finalizedHeadSha: string | null;
      readonly remoteUrl?: string | undefined;
      readonly cloneToken?: string | undefined;
    }
  | {
      readonly kind: "unchanged";
      readonly threadId: string;
      readonly contentSha256: string;
    }
  | {
      readonly kind: "error";
      readonly threadId: string;
      readonly responseCode: string | null;
      readonly message: string;
    };

export function parseGitExportPrepareResult(value: unknown): GitExportPrepareData | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const changed = parseBoolean(rec["changed"]);
  const contentSha256 = parseString(rec["contentSha256"]);
  if (changed === null || contentSha256 === null) return null;
  if (!changed) {
    return { changed: false, contentSha256 };
  }
  const repoName = parseString(rec["repoName"]);
  const branch = parseString(rec["branch"]);
  const expiresAt = parseFiniteNumber(rec["expiresAt"]);
  if (repoName === null || branch === null || expiresAt === null) return null;
  const rawRemote = parseString(rec["remoteUrl"]);
  const remoteUrl =
    rawRemote !== null && rawRemote.startsWith("https://") ? rawRemote : undefined;
  const rawToken = parseString(rec["cloneToken"]);
  const cloneToken = rawToken !== null && rawToken.length > 0 ? rawToken : undefined;
  const rawHeadSha = parseString(rec["headSha"]);
  const headSha = rawHeadSha !== null && rawHeadSha.length > 0 ? rawHeadSha : undefined;
  const rawStatus = parseString(rec["status"]);
  const status = rawStatus !== null && rawStatus.length > 0 ? rawStatus : undefined;
  return {
    changed: true,
    repoName,
    branch,
    contentSha256,
    expiresAt,
    ...(status !== undefined ? { status } : {}),
    ...(headSha !== undefined ? { headSha } : {}),
    ...(remoteUrl !== undefined ? { remoteUrl } : {}),
    ...(cloneToken !== undefined ? { cloneToken } : {}),
  };
}

export function parseGitExportHeadResult(value: unknown): GitExportHeadData | null {
  const rec = parseRecord(value);
  if (rec === null) return null;
  const repoName = parseString(rec["repoName"]);
  const headSha = parseString(rec["headSha"]);
  const status = parseString(rec["status"]);
  if (repoName === null || headSha === null || status === null) return null;
  return { repoName, headSha, status };
}

function stripNullBytes(text: string): string {
  return text.replace(/\0/g, "");
}

function byteSize(text: string): number {
  return TEXT_ENCODER.encode(text).byteLength;
}

function clampTextToFileLimits(raw: string): string {
  const sanitized = stripNullBytes(raw);
  const lines = sanitized.split(/\r?\n/).slice(0, MAX_LINES_PER_FILE);
  let text = lines.join("\n");
  while (byteSize(text) > MAX_BYTES_PER_FILE && text.length > 0) {
    text = text.slice(0, Math.floor(text.length * 0.9));
  }
  return text;
}

function chunkLinesForMarkdown(lines: readonly string[], maxLines: number): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let currentBytes = 0;
  for (const line of lines) {
    const cleanLine = stripNullBytes(line);
    const lineBytes = byteSize(cleanLine) + 1;
    if (
      current.length > 0 &&
      (current.length >= maxLines || currentBytes + lineBytes > MAX_BYTES_PER_FILE - 512)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    if (lineBytes > MAX_BYTES_PER_FILE - 512) {
      current.push(cleanLine.slice(0, Math.max(1, MAX_BYTES_PER_FILE - 1024)));
      currentBytes += MAX_BYTES_PER_FILE - 1024;
    } else {
      current.push(cleanLine);
      currentBytes += lineBytes;
    }
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

/**
 * Builds deterministic, text-only Markdown/JSON export files satisfying Worker
 * `validateExportFiles` guardrails (safe paths, no dotfiles/.git, no null bytes,
 * line/byte/file caps).
 */
export function buildThreadExportFiles(params: {
  readonly topicTitle: string;
  readonly mode: string;
  readonly messages: readonly WorkspaceMessage[];
  readonly learningMap: LearningMapModel;
}): readonly GitExportFile[] {
  const safeTitle = stripNullBytes(params.topicTitle).trim() || "Learning Thread";
  const readmeContent = clampTextToFileLimits(
    [
      `# ${safeTitle}`,
      "",
      `- Mode: ${stripNullBytes(params.mode)}`,
      `- Messages: ${params.messages.length}`,
      `- Map nodes: ${params.learningMap.nodes.length}`,
      `- Map edges: ${params.learningMap.edges.length}`,
    ].join("\n"),
  );

  const mapJsonRaw = JSON.stringify(
    {
      title: safeTitle,
      mode: stripNullBytes(params.mode),
      learningMap: params.learningMap,
    },
    null,
    2,
  );
  const mapJsonContent = stripNullBytes(mapJsonRaw);
  const includeFullMap =
    mapJsonContent.split(/\r?\n/).length <= MAX_LINES_PER_FILE &&
    byteSize(mapJsonContent) <= MAX_BYTES_PER_FILE;
  const mapFile: GitExportFile = includeFullMap
    ? { path: "learning-map.json", content: mapJsonContent }
    : {
        path: "learning-map.json",
        content: stripNullBytes(
          JSON.stringify({
            title: safeTitle,
            mode: stripNullBytes(params.mode),
            nodeCount: params.learningMap.nodes.length,
            edgeCount: params.learningMap.edges.length,
          }),
        ),
      };

  const transcriptLines: string[] = [`# Transcript: ${safeTitle}`, ""];
  for (const msg of params.messages) {
    const speaker = msg.role === "user" ? "User" : msg.role === "assistant" ? "Assistant" : "System";
    transcriptLines.push(`## ${speaker}`);
    transcriptLines.push("");
    for (const line of stripNullBytes(msg.text).split(/\r?\n/)) {
      transcriptLines.push(line);
    }
    transcriptLines.push("");
  }

  const transcriptChunks = chunkLinesForMarkdown(transcriptLines, MAX_LINES_PER_FILE);
  const files: GitExportFile[] = [
    { path: "README.md", content: readmeContent },
    mapFile,
  ];
  let totalBytes = byteSize(readmeContent) + byteSize(mapFile.content);

  const maxTranscriptFiles = MAX_FILES_PER_EXPORT - files.length;
  for (let i = 0; i < Math.min(transcriptChunks.length, maxTranscriptFiles); i += 1) {
    const chunk = transcriptChunks[i];
    if (chunk === undefined) continue;
    const content = clampTextToFileLimits(chunk.join("\n"));
    const size = byteSize(content);
    if (totalBytes + size > MAX_TOTAL_BYTES) {
      break;
    }
    const path = transcriptChunks.length === 1 ? "transcript.md" : `transcript-${i + 1}.md`;
    files.push({ path, content });
    totalBytes += size;
  }

  return files;
}

/**
 * Calls PATCH /api/threads/:id/export-git/head to finalize a client-pushed commit SHA.
 */
export async function finalizeGitExportHead(
  threadId: string,
  payload: {
    readonly repoName: string;
    readonly headSha: string;
    readonly contentSha256: string;
  },
  signal?: AbortSignal,
): Promise<ApiResult<GitExportHeadData>> {
  return apiFetch(`/api/threads/${encodeURIComponent(threadId)}/export-git/head`, parseGitExportHeadResult, {
    method: "PATCH",
    body: JSON.stringify(payload),
    ...(signal !== undefined ? { signal } : {}),
  });
}
