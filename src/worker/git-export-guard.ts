import {
  CONTROL_CHAR_PATTERN,
  countLines,
  SAFE_SEGMENT_PATTERN,
} from "../shared/cartridge-schema.js";
import { sha256Hex } from "./crypto.js";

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
}

export interface ExportValidationResult {
  readonly ok: boolean;
  readonly responseCode?: "DISALLOWED_FILE_TYPE" | "INVALID_EXPORT_PATH" | "EXPORT_SIZE_LIMIT_EXCEEDED";
  readonly message?: string;
}

export interface CanExportResult {
  readonly allowed: boolean;
  readonly statusCode: 200 | 429;
  readonly responseCode: "OK" | "NO_CHANGES_TO_EXPORT" | "EXPORT_RATE_LIMITED";
}

const TEXT_ENCODER = new TextEncoder();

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
 * duplicate paths, and line/byte caps.
 */
export function validateExportFiles(files: readonly ExportFileEntry[]): ExportValidationResult {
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
    const byteLength = TEXT_ENCODER.encode(file.content).byteLength;
    totalBytes += byteLength;

    if (lineCount > MAX_LINES_PER_FILE || byteLength > MAX_BYTES_PER_FILE || totalBytes > MAX_TOTAL_BYTES) {
      return {
        ok: false,
        responseCode: "EXPORT_SIZE_LIMIT_EXCEEDED",
        message: "Export exceeds line or byte guardrail limits.",
      };
    }
  }

  return { ok: true };
}

/**
 * Computes a deterministic SHA-256 hash over sorted trimmed relative paths and contents.
 */
export async function computeCanonicalExportHash(files: readonly ExportFileEntry[]): Promise<string> {
  const sorted = files
    .map((f) => ({ path: f.path.trim(), content: f.content }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const canonical = sorted.map((f) => `${f.path}\n${f.content.length}\n${f.content}`).join("\n---\n");
  return sha256Hex(canonical);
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
