import {
  CONTROL_CHAR_PATTERN,
  countLines,
  SAFE_SEGMENT_PATTERN,
} from "../shared/cartridge-schema.js";
import { sha256HexBytes } from "./crypto.js";

const ALLOWED_EXTENSIONS = new Set<string>([".md", ".json", ".txt", ".log", ".diff"]);
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;
const MAX_FILES_PER_EXPORT = 20;
const MAX_LINES_PER_FILE = 500;
const MAX_BYTES_PER_FILE = 64 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024;
export const MAX_PATH_LENGTH = 256;
export const MAX_PATH_DEPTH = 8;
export const MAX_TOTAL_DIRECTORIES = 32;
export const DEFAULT_MAX_EXPORTS_PER_24H = 5;

export interface ExportFileEntry {
  readonly path: string;
  readonly content: string;
  readonly contentBytes?: Uint8Array<ArrayBuffer> | undefined;
}

export interface EncodedExportFileEntry extends ExportFileEntry {
  readonly contentBytes: Uint8Array<ArrayBuffer>;
}

export type ExportValidationErrorCode =
  | "DISALLOWED_FILE_TYPE"
  | "INVALID_EXPORT_PATH"
  | "EXPORT_SIZE_LIMIT_EXCEEDED";

export interface ExportValidationResult {
  readonly ok: boolean;
  readonly responseCode?: ExportValidationErrorCode;
  readonly message?: string;
}

export type ExportValidateAndEncodeResult =
  | {
      readonly ok: true;
      readonly encodedFiles: readonly EncodedExportFileEntry[];
    }
  | {
      readonly ok: false;
      readonly responseCode: ExportValidationErrorCode;
      readonly message: string;
    };

export interface CanExportResult {
  readonly allowed: boolean;
  readonly statusCode: 200 | 429;
  readonly responseCode: "OK" | "NO_CHANGES_TO_EXPORT" | "EXPORT_RATE_LIMITED";
}

const TEXT_ENCODER = new TextEncoder();
const CANONICAL_SEPARATOR = TEXT_ENCODER.encode("\n---\n");

function extensionOf(path: string): string {
  const lastSlash = path.lastIndexOf("/");
  const base = path.slice(lastSlash + 1);
  const idx = base.lastIndexOf(".");
  if (idx <= 0) {
    return "";
  }
  return base.slice(idx).toLowerCase();
}

/**
 * Validates allow-listed doc/text extensions, safe relative paths, binary null bytes,
 * duplicate paths, and line/byte caps, returning UTF-8 encoded entries for reuse.
 */
export function validateAndEncodeExportFiles(
  files: readonly ExportFileEntry[],
): ExportValidateAndEncodeResult {
  if (files.length === 0 || files.length > MAX_FILES_PER_EXPORT) {
    return {
      ok: false,
      responseCode: "EXPORT_SIZE_LIMIT_EXCEEDED",
      message: `Export must contain between 1 and ${MAX_FILES_PER_EXPORT} files.`,
    };
  }

  let totalBytes = 0;
  const seenPaths = new Set<string>();
  const seenDirs = new Set<string>();
  const encodedFiles: EncodedExportFileEntry[] = [];
  for (const file of files) {
    const rawPath = file.path;
    if (rawPath.length > MAX_PATH_LENGTH) {
      return {
        ok: false,
        responseCode: "INVALID_EXPORT_PATH",
        message: `Export path must not exceed ${MAX_PATH_LENGTH} characters.`,
      };
    }
    if (
      rawPath.length === 0 ||
      rawPath !== rawPath.trim() ||
      CONTROL_CHAR_PATTERN.test(rawPath) ||
      rawPath.startsWith("/") ||
      rawPath.includes("\\") ||
      WINDOWS_DRIVE_PATTERN.test(rawPath)
    ) {
      return {
        ok: false,
        responseCode: "INVALID_EXPORT_PATH",
        message: "Export path must be a safe relative path.",
      };
    }

    const segments = rawPath.split("/");
    if (segments.length > MAX_PATH_DEPTH) {
      return {
        ok: false,
        responseCode: "INVALID_EXPORT_PATH",
        message: `Export path depth must not exceed ${MAX_PATH_DEPTH} segments.`,
      };
    }
    if (
      segments.some(
        (segment) =>
          segment.length === 0 ||
          segment === "." ||
          segment === ".." ||
          segment.toLowerCase() === ".git" ||
          !SAFE_SEGMENT_PATTERN.test(segment),
      )
    ) {
      return {
        ok: false,
        responseCode: "INVALID_EXPORT_PATH",
        message: "Export path must be a safe relative path.",
      };
    }

    if (seenPaths.has(rawPath)) {
      return {
        ok: false,
        responseCode: "INVALID_EXPORT_PATH",
        message: "Export contains duplicate file paths.",
      };
    }
    if (seenDirs.has(rawPath)) {
      return {
        ok: false,
        responseCode: "INVALID_EXPORT_PATH",
        message: "Export contains colliding file and directory paths.",
      };
    }

    let dirPrefix = "";
    for (let i = 0; i < segments.length - 1; i += 1) {
      const segment = segments[i];
      if (segment === undefined) continue;
      dirPrefix = dirPrefix.length === 0 ? segment : `${dirPrefix}/${segment}`;
      if (seenPaths.has(dirPrefix)) {
        return {
          ok: false,
          responseCode: "INVALID_EXPORT_PATH",
          message: "Export contains colliding file and directory paths.",
        };
      }
      seenDirs.add(dirPrefix);
      if (seenDirs.size > MAX_TOTAL_DIRECTORIES) {
        return {
          ok: false,
          responseCode: "INVALID_EXPORT_PATH",
          message: `Export must not exceed ${MAX_TOTAL_DIRECTORIES} unique directories.`,
        };
      }
    }
    seenPaths.add(rawPath);

    if (!ALLOWED_EXTENSIONS.has(extensionOf(rawPath))) {
      return {
        ok: false,
        responseCode: "DISALLOWED_FILE_TYPE",
        message: "Only .md, .json, .txt, .log, and .diff files may be exported.",
      };
    }

    if (file.content.includes("\0")) {
      return {
        ok: false,
        responseCode: "DISALLOWED_FILE_TYPE",
        message: "Binary null bytes are not allowed in exported text files.",
      };
    }

    const lineCount = countLines(file.content);
    const contentBytes = TEXT_ENCODER.encode(file.content);
    const byteLength = contentBytes.byteLength;
    totalBytes += byteLength;

    if (lineCount > MAX_LINES_PER_FILE || byteLength > MAX_BYTES_PER_FILE || totalBytes > MAX_TOTAL_BYTES) {
      return {
        ok: false,
        responseCode: "EXPORT_SIZE_LIMIT_EXCEEDED",
        message: "Export exceeds line or byte guardrail limits.",
      };
    }

    encodedFiles.push({
      path: rawPath,
      content: file.content,
      contentBytes,
    });
  }

  return { ok: true, encodedFiles };
}

/**
 * Validates allow-listed doc/text extensions, safe relative paths, binary null bytes,
 * duplicate paths, and line/byte caps.
 */
export function validateExportFiles(files: readonly ExportFileEntry[]): ExportValidationResult {
  const result = validateAndEncodeExportFiles(files);
  if (!result.ok) {
    return result;
  }
  return { ok: true };
}

/**
 * Computes a deterministic SHA-256 hash over sorted trimmed relative paths and contents.
 */
export async function computeCanonicalExportHash(files: readonly ExportFileEntry[]): Promise<string> {
  const sorted = files
    .map((f) => ({
      path: f.path.trim(),
      content: f.content,
      contentBytes: f.contentBytes,
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const encodedEntries: Array<{
    readonly headerBytes: Uint8Array<ArrayBuffer>;
    readonly contentBytes: Uint8Array<ArrayBuffer>;
  }> = [];
  let totalBytes =
    sorted.length > 1 ? (sorted.length - 1) * CANONICAL_SEPARATOR.byteLength : 0;

  for (const entry of sorted) {
    // Preserve entry.content.length (UTF-16 code units, not UTF-8 byte length)
    // so existing threads.last_export_hash values in D1 remain identical.
    const headerBytes = TEXT_ENCODER.encode(`${entry.path}\n${entry.content.length}\n`);
    const contentBytes = entry.contentBytes ?? TEXT_ENCODER.encode(entry.content);
    totalBytes += headerBytes.byteLength + contentBytes.byteLength;
    encodedEntries.push({ headerBytes, contentBytes });
  }

  const payload = new Uint8Array(new ArrayBuffer(totalBytes));
  let offset = 0;
  for (let i = 0; i < encodedEntries.length; i += 1) {
    if (i > 0) {
      payload.set(CANONICAL_SEPARATOR, offset);
      offset += CANONICAL_SEPARATOR.byteLength;
    }
    const entry = encodedEntries[i];
    if (entry === undefined) continue;
    payload.set(entry.headerBytes, offset);
    offset += entry.headerBytes.byteLength;
    payload.set(entry.contentBytes, offset);
    offset += entry.contentBytes.byteLength;
  }

  return sha256HexBytes(payload);
}

/**
 * Enforces idempotent no-op detection and the 24-hour export rate limit.
 */
export function canExportGit(
  lastExportHash: string | null,
  nextHash: string,
  exportsLast24h: number,
  maxPerDay = DEFAULT_MAX_EXPORTS_PER_24H,
): CanExportResult {
  if (lastExportHash !== null && lastExportHash === nextHash) {
    return { allowed: false, statusCode: 200, responseCode: "NO_CHANGES_TO_EXPORT" };
  }
  if (exportsLast24h >= maxPerDay) {
    return { allowed: false, statusCode: 429, responseCode: "EXPORT_RATE_LIMITED" };
  }
  return { allowed: true, statusCode: 200, responseCode: "OK" };
}
