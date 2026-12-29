import type { ApiEnvelope } from "../shared/api-envelope.js";
import { parseApiEnvelope, type Parser } from "../shared/runtime-guards.js";

const SESSION_BYOK_STORAGE_KEY = "prismoar.sessionByokKey";

/**
 * Reads a non-HttpOnly cookie value (such as __Host-csrf) by name.
 */
export function readCookie(name: string): string {
  if (typeof document === "undefined") {
    return "";
  }
  const prefix = `${name}=`;
  for (const part of document.cookie.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      return trimmed.slice(prefix.length);
    }
  }
  return "";
}

/**
 * Returns true when an error or AbortSignal represents an intentional fetch abort.
 */
export function isAbortError(err: unknown, signal?: AbortSignal | null): boolean {
  if (signal?.aborted === true) {
    return true;
  }
  if (err instanceof DOMException && err.name === "AbortError") {
    return true;
  }
  if (err instanceof Error && err.name === "AbortError") {
    return true;
  }
  return false;
}

/**
 * Reads the optional unsaved BYOK key stored strictly in per-tab sessionStorage.
 */
export function getSessionByokKey(): string {
  try {
    return window.sessionStorage.getItem(SESSION_BYOK_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

/**
 * Saves or clears the unsaved BYOK key in per-tab sessionStorage.
 */
export function setSessionByokKey(value: string): void {
  try {
    if (value.trim().length === 0) {
      window.sessionStorage.removeItem(SESSION_BYOK_STORAGE_KEY);
    } else {
      window.sessionStorage.setItem(SESSION_BYOK_STORAGE_KEY, value.trim());
    }
  } catch {
    // Ignore storage failures in restricted contexts.
  }
}

export interface ApiResult<TData> {
  readonly ok: boolean;
  readonly status: number;
  readonly envelope: ApiEnvelope<TData> | null;
}

/**
 * Typed fetch wrapper that attaches X-CSRF-Token for mutating requests,
 * X-Sarvam-Key when a per-tab session BYOK key is set, and validates the
 * response envelope and data payload at runtime.
 */
export async function apiFetch<TData>(
  path: string,
  parseData: Parser<TData>,
  init: RequestInit = {},
): Promise<ApiResult<TData>> {
  const method = (init.method ?? "GET").toUpperCase();
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !(init.body instanceof FormData) && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    const csrf = readCookie("__Host-csrf");
    if (csrf.length > 0) {
      headers.set("X-CSRF-Token", csrf);
    }
  }
  const sessionKey = getSessionByokKey();
  if (sessionKey.length > 0) {
    headers.set("X-Sarvam-Key", sessionKey);
  }
  const response = await fetch(path, { ...init, headers });
  let envelope: ApiEnvelope<TData> | null = null;
  try {
    const raw: unknown = await response.json();
    envelope = parseApiEnvelope(raw, parseData);
  } catch (err: unknown) {
    if (isAbortError(err, init.signal)) {
      throw err;
    }
    envelope = null;
  }
  return {
    ok: response.ok && envelope?.success === true,
    status: response.status,
    envelope,
  };
}
