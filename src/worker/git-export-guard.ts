import { sha256Hex } from "./crypto.js";

const ALLOWED_EXTENSIONS = new Set<string>([".md", ".json", ".txt", ".log", ".diff"]);
const MAX_FILES_PER_EXPORT = 20;
const MAX_LINES_PER_FILE = 500;
const MAX_BYTES_PER_FILE = 64 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024;
const DEFAULT_MAX_EXPORTS_PER_24H = 5;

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
  const idx = path.lastIndexOf(".");
  if (idx < 0) {
    return "";
  }
  return path.slice(idx).toLowerCase();
}

/**
 * Validates allow-listed doc/text extensions, safe relative paths, and line/byte caps.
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
  for (const file of files) {
    const cleanPath = file.path.trim();
    if (
      cleanPath.length === 0 ||
      cleanPath.startsWith("/") ||
      cleanPath.includes("\\") ||
      cleanPath.split("/").some((segment) => segment === ".." || segment.length === 0)
    ) {
      return {
        ok: false,
        responseCode: "INVALID_EXPORT_PATH",
        message: "Export path must be a safe relative path.",
      };
    }

    if (!ALLOWED_EXTENSIONS.has(extensionOf(cleanPath))) {
      return {
        ok: false,
        responseCode: "DISALLOWED_FILE_TYPE",
        message: "Only .md, .json, .txt, .log, and .diff files may be exported.",
      };
    }

    const lineCount = file.content.split(/\r?\n/).length;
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
 * Computes a deterministic SHA-256 hash over sorted relative paths and contents.
 */
export async function computeCanonicalExportHash(files: readonly ExportFileEntry[]): Promise<string> {
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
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
