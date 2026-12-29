import type { ApiEnvelope, ApiErrorDetail, ApiScalar } from "./api-envelope.js";
import {
  validateBundle,
  type BundleFile,
  type CartridgeBundle,
  type GraphEdge,
  type GraphNode,
  type LearningModeId,
} from "./cartridge-schema.js";

/**
 * Runtime parser function that validates an unknown value and returns the
 * narrowed type `T`, or `null` when validation fails.
 */
export type Parser<T> = (value: unknown) => T | null;

/**
 * Type guard verifying that a value is a non-null, non-array plain object record.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parses a plain object record or returns `null` for primitives, arrays, or `null`.
 */
export function parseRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

/**
 * Parses a string value or returns `null`.
 */
export function parseString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/**
 * Returns a trimmed string when `value` is a string, or `""` otherwise.
 */
export function asTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Returns the original string when `value` is a non-whitespace string, or `undefined` otherwise.
 */
export function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/**
 * Parses a finite number value or returns `null`.
 */
export function parseFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Parses a boolean value or returns `null`.
 */
export function parseBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

/**
 * Type guard for nullable string fields (`string | null`).
 */
export function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

/**
 * Type guard for nullable finite number fields (`number | null`).
 */
export function isNullableNumber(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

/**
 * Type guard for scalar values permitted in `ApiErrorDetail.details`.
 */
export function isApiScalar(value: unknown): value is ApiScalar {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return true;
  }
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Creates a parser that matches one of the allowed string literal values.
 */
export function parseLiteral<T extends string>(...allowed: readonly T[]): Parser<T> {
  return (value: unknown): T | null => {
    if (typeof value !== "string") {
      return null;
    }
    for (const candidate of allowed) {
      if (value === candidate) {
        return candidate;
      }
    }
    return null;
  };
}

/**
 * Creates a parser for homogeneous readonly arrays where every element must
 * satisfy `itemParser`.
 */
export function parseArray<T>(itemParser: Parser<T>): Parser<readonly T[]> {
  return (value: unknown): readonly T[] | null => {
    if (!Array.isArray(value)) {
      return null;
    }
    const items: T[] = [];
    for (const element of value) {
      const parsed = itemParser(element);
      if (parsed === null) {
        return null;
      }
      items.push(parsed);
    }
    return items;
  };
}

/**
 * Parses an `ApiErrorDetail` object or returns `null` when malformed.
 */
export function parseApiErrorDetail(value: unknown): ApiErrorDetail | null {
  const rec = parseRecord(value);
  if (rec === null) {
    return null;
  }
  const code = parseString(rec["code"]);
  const retryable = parseBoolean(rec["retryable"]);
  if (code === null || retryable === null) {
    return null;
  }
  const rawDetails = rec["details"];
  if (rawDetails === undefined) {
    return { code, retryable };
  }
  const detailsRec = parseRecord(rawDetails);
  if (detailsRec === null) {
    return null;
  }
  const details: Record<string, ApiScalar> = {};
  for (const [k, v] of Object.entries(detailsRec)) {
    if (!isApiScalar(v)) {
      return null;
    }
    details[k] = v;
  }
  return { code, retryable, details };
}

/**
 * Validates an unknown JSON payload against the `ApiEnvelope<TData>` wire format,
 * enforcing mutually exclusive `success`/`data`/`error` branches.
 */
export function parseApiEnvelope<TData>(
  value: unknown,
  parseData: Parser<TData>,
): ApiEnvelope<TData> | null {
  const rec = parseRecord(value);
  if (rec === null) {
    return null;
  }

  const success = parseBoolean(rec["success"]);
  const statusCode = parseFiniteNumber(rec["statusCode"]);
  const responseCode = parseString(rec["responseCode"]);
  const message = parseString(rec["message"]);
  const requestId = parseString(rec["requestId"]);
  const timestamp = parseString(rec["timestamp"]);

  if (
    success === null ||
    statusCode === null ||
    responseCode === null ||
    message === null ||
    requestId === null ||
    timestamp === null
  ) {
    return null;
  }

  const rawError = rec["error"];
  const rawData = rec["data"];

  if (success) {
    if (rawError !== null || rawData === null) {
      return null;
    }
    const parsedData = parseData(rawData);
    if (parsedData === null) {
      return null;
    }
    return {
      success: true,
      statusCode,
      responseCode,
      message,
      requestId,
      timestamp,
      data: parsedData,
      error: null,
    };
  }

  if (rawData !== null || rawError === null) {
    return null;
  }
  const error = parseApiErrorDetail(rawError);
  if (error === null) {
    return null;
  }
  return {
    success: false,
    statusCode,
    responseCode,
    message,
    requestId,
    timestamp,
    data: null,
    error,
  };
}

const parseLearningMode = /*#__PURE__*/ parseLiteral<LearningModeId>("diagnose", "guided_chat", "quest");

function parseGraphNode(value: unknown): GraphNode | null {
  const rec = parseRecord(value);
  if (rec === null) {
    return null;
  }
  const id = parseString(rec["id"]);
  const label = parseString(rec["label"]);
  const kind = parseString(rec["kind"]);
  if (id === null || label === null || kind === null) {
    return null;
  }
  return { id, label, kind };
}

function parseGraphEdge(value: unknown): GraphEdge | null {
  const rec = parseRecord(value);
  if (rec === null) {
    return null;
  }
  const src = parseString(rec["src"]);
  const dst = parseString(rec["dst"]);
  const label = parseString(rec["label"]);
  const probability = parseFiniteNumber(rec["probability"]);
  if (src === null || dst === null || label === null || probability === null) {
    return null;
  }
  return { src, dst, label, probability };
}

function parseBundleFile(value: unknown): BundleFile | null {
  const rec = parseRecord(value);
  if (rec === null) {
    return null;
  }
  const path = parseString(rec["path"]);
  const content = parseString(rec["content"]);
  if (path === null || content === null) {
    return null;
  }
  return { path, content };
}

const parseGraphNodes = /*#__PURE__*/ parseArray(parseGraphNode);
const parseGraphEdges = /*#__PURE__*/ parseArray(parseGraphEdge);
const parseBundleFiles = /*#__PURE__*/ parseArray(parseBundleFile);

/**
 * Structurally parses an unknown JSON value into a `CartridgeBundle` and runs
 * `validateBundle` to enforce graph acyclicity, path safety, and size limits.
 */
export function parseCartridgeBundle(value: unknown): CartridgeBundle | null {
  const rec = parseRecord(value);
  if (rec === null) {
    return null;
  }
  const id = parseString(rec["id"]);
  const title = parseString(rec["title"]);
  const mode = parseLearningMode(rec["mode"]);
  const graphRec = parseRecord(rec["graph"]);
  const files = parseBundleFiles(rec["files"]);
  if (id === null || title === null || mode === null || graphRec === null || files === null) {
    return null;
  }
  const nodes = parseGraphNodes(graphRec["nodes"]);
  const edges = parseGraphEdges(graphRec["edges"]);
  if (nodes === null || edges === null) {
    return null;
  }
  const bundle: CartridgeBundle = {
    id,
    title,
    mode,
    graph: { nodes, edges },
    files,
  };
  if (!validateBundle(bundle).valid) {
    return null;
  }
  return bundle;
}
